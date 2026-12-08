import { createIntl } from "react-intl";
import { catalogs } from "./i18n/messages.js";
import type { Translate } from "./i18n/IntlProvider.js";
import { describe, expect, it } from "vite-plus/test";
import type { Data } from "./services.js";
import {
  activityLabel,
  activityRunLabel,
  agentSettledStatusOf,
  executionOutcome,
  processItems,
  toolActionText,
  executionSegments,
  hasForkPreTurnCompaction,
  hasVisibleProgressEntries,
  progressGroups,
  splitInlineThinking,
  splitTurnTrailingNotices,
  activityRuns,
  isTruncatedReasoningFragment,
  normalizeCommandPreview,
  reasoningPreview,
  timelineItems,
  statusTarget,
  toolPresentation,
  additionalSettlementMessages,
  turnSettlementMessage,
} from "./conversationPresentation.js";
import { turnTimelineNotices } from "./conversationEvents.js";
import { hasTraceProgressSteps } from "./ConversationTimeline.js";

const intl = createIntl({ locale: "zh-CN", messages: catalogs["zh-CN"] });
const t: Translate = (id, values) => intl.formatMessage({ id }, values);

describe("Turn settlement", () => {
  const terminal = (status: string, code: string, source: string, reason: string) => ({
    status,
    interruption: "userPause",
    error: {
      message: "stop_requested",
      outcome: {
        code,
        class: status === "failed" ? "infrastructure" : "interrupted",
        source,
        details: { reason },
      },
    },
  });
  it("distinguishes an admitted stop, a shutdown and a later recovery", () => {
    for (const [source, reason, message] of [
      ["core", "stop_requested", "chat.timeline.interruption.stop"],
      ["core", "core_shutdown_observed", "chat.timeline.interruption.shutdown"],
      ["core_recovery", "unfinished_turn_on_recovery", "chat.timeline.interruption.coreRecovery"],
      ["provider_stream", "stop_requested", "chat.timeline.interruption.other"],
      ["core", "future_reason", "chat.timeline.interruption.other"],
    ])
      expect(
        turnSettlementMessage(terminal("interrupted", "HARNESS_INTERRUPTED", source, reason)),
      ).toBe(message);
    expect(turnSettlementMessage({ status: "interrupted", interruption: "userPause" })).toBe(
      "chat.timeline.interruption.userPause",
    );
  });
  it("shows unresolved cleanup alongside the original failure without trusting free text", () => {
    const receipt = (issues: unknown) => ({
      status: "failed",
      error: {
        outcome: {
          code: "LLM_RESPONSE_TIMEOUT",
          source: "core_model",
          details: { settlementIssues: issues },
        },
      },
    });
    expect(additionalSettlementMessages(receipt(["runtime_scope_cleanup_unconfirmed"]))).toEqual([
      "chat.timeline.interruption.cleanup",
    ]);
    expect(additionalSettlementMessages(receipt("runtime_scope_cleanup_unconfirmed"))).toEqual([]);
  });
  it("keeps a concurrent unknown hook visible alongside an unknown process", () => {
    const turn = terminal(
      "failed",
      "HARNESS_INTERNAL_ERROR",
      "core_recovery",
      "unknown_process_outcome",
    );
    const receipt = (issues: string[]) => ({
      ...turn,
      error: {
        ...turn.error,
        outcome: {
          ...turn.error.outcome,
          details: { ...turn.error.outcome.details, settlementIssues: issues },
        },
      },
    });
    expect(additionalSettlementMessages(receipt(["unknown_process_outcome"]))).toEqual([]);
    expect(
      additionalSettlementMessages(
        receipt([
          "unknown_process_outcome",
          "unknown_hook_outcome",
          "unknown_hook_outcome",
          "runtime_scope_cleanup_unconfirmed",
          "workgroup_cleanup_unconfirmed",
          "unlisted",
        ]),
      ),
    ).toEqual(["chat.timeline.interruption.hookUnknown", "chat.timeline.interruption.cleanup"]);
  });
  it("keeps an unconfirmed side effect or provider failure visible despite a pause marker", () => {
    expect(
      turnSettlementMessage(
        terminal("failed", "HARNESS_INTERNAL_ERROR", "core_recovery", "unknown_tool_outcome"),
      ),
    ).toBe("chat.timeline.interruption.toolUnknown");
    expect(
      turnSettlementMessage(
        terminal("failed", "LLM_RESPONSE_FAILED", "provider_stream", "stop_requested"),
      ),
    ).toBeUndefined();
  });
});

describe("history group identity", () => {
  it("keeps process settlement and all detail handles when command output is deferred", () => {
    const command = (id: string, tool: string, state: string, commandStatus: string) => ({
      id,
      type: "dynamicToolCall",
      tool,
      arguments: { processId: "p" },
      status: "completed",
      success: true,
      contentItems: [
        {
          type: "text",
          text: JSON.stringify({ processId: "p", state, commandStatus, outputReadComplete: true }),
        },
      ],
    });
    const source = [
      command("start", "run_command", "running", "running"),
      command("end", "read_process", "exited", "succeeded"),
    ];
    const deferred = source.map((preview) => ({
      id: preview.id,
      type: "historyDeferred",
      originalType: "dynamicToolCall",
      preview,
    }));
    const grouped = executionSegments(deferred, "completed")[0].items[0];
    expect(grouped.processResult.commandStatus).toBe("succeeded");
    expect(grouped.processRecords.map((item: Data) => item.deferredHistory.id)).toEqual([
      "start",
      "end",
    ]);
    expect(toolPresentation(grouped).running).toBe(false);
  });
  it("keeps deferred tool details inside the same process group after loading", () => {
    const before = [read("a"), read("b")];
    const deferred = before.map((item) => ({
      id: item.id,
      type: "historyDeferred",
      originalType: "dynamicToolCall",
    }));
    const groups = (items: Data[]) => progressGroups(executionSegments(items, "completed"), "t");
    expect(groups(deferred).map((group) => group.id)).toEqual(
      groups(before).map((group) => group.id),
    );
    expect(groups(deferred)[0].progress).toBe(true);
    expect(executionSegments(deferred, "completed")[0].items.map((item: Data) => item.id)).toEqual([
      "a",
      "b",
    ]);
  });
  it("keeps a reasoning disclosure and ordered reload slot across a known page gap", () => {
    const first = { id: "r1", type: "reasoning", summary: ["first"] };
    const last = { id: "r2", type: "reasoning", summary: ["last"] };
    const before = timelineItems([first, last]);
    const gap = { id: "gap", type: "historyPageGap", topologyKnown: true };
    const missing = timelineItems([first, gap, last]);
    expect(missing).toHaveLength(1);
    expect(missing[0].id).toBe(before[0].id);
    expect(missing[0].items.map((item: Data) => item.id)).toEqual(["r1", "gap", "r2"]);
    expect(timelineItems([first, { ...gap, topologyKnown: false }, last])).toHaveLength(3);
  });
  const commentary = (id: string) => ({ id, type: "agentMessage", phase: "commentary", text: id });
  it("missing page slots do not split an established progress group", () => {
    const full = [commentary("a"), commentary("b"), commentary("c")];
    const omitted = [
      full[0],
      { id: "gap", type: "historyPageGap", topologyKnown: true },
      { ...full[1], text: undefined, historyOmitted: true },
      full[2],
    ];
    const groups = (items: Data[]) => progressGroups(executionSegments(items, "completed"), "t");
    expect(groups(omitted).map((group) => group.id)).toEqual(groups(full).map((group) => group.id));
    expect(groups(omitted).filter((group) => group.progress)).toHaveLength(1);
  });
  it.each(["userMessage", "agentMedia", "questionAnswer", "agentMessage"])(
    "omitted %s remains a real semantic boundary",
    (type) => {
      const boundary = {
        id: "boundary",
        type,
        phase: "final_answer",
        text: "answer",
        historyOmitted: true,
      };
      const groups = progressGroups(
        executionSegments([commentary("a"), boundary, commentary("c")], "completed"),
        "t",
      );
      expect(groups.filter((group) => group.progress).map((group) => group.id)).toEqual([
        "progress:t",
        "progress:boundary",
      ]);
    },
  );
  it("omitted first tool keeps execution identity while its body is evicted", () => {
    const full = [read("a"), read("b")];
    const missing = [{ ...full[0], historyOmitted: true }, full[1]];
    expect(executionSegments(missing, "completed")[0].id).toBe(
      executionSegments(full, "completed")[0].id,
    );
  });
  it("detects when a progress group has only historyOmitted entries so empty disclosures are suppressed", () => {
    const boundary = {
      id: "qa",
      type: "questionAnswer",
      historyOmitted: true,
    };
    const groups = progressGroups(
      executionSegments(
        [
          { id: "c1", type: "agentMessage", phase: "commentary", historyOmitted: true },
          { id: "t1", type: "dynamicToolCall", historyOmitted: true },
          boundary,
          commentary("c2"),
        ],
        "interrupted",
      ),
      "t",
    );
    const progress = groups.filter((group) => group.progress);
    expect(progress).toHaveLength(2);
    expect(hasVisibleProgressEntries(progress[0].entries)).toBe(false);
    expect(hasVisibleProgressEntries(progress[1].entries)).toBe(true);
  });
});

describe("statusTarget", () => {
  it("keeps a one-line command as is, with collapsed whitespace", () => {
    expect(statusTarget("pnpm   --dir clients/gui\ttypecheck")).toBe(
      "pnpm --dir clients/gui typecheck",
    );
  });

  it("stops a heredoc at its opening marker", () => {
    const command = "python3 - <<'PY'\nimport pathlib,json\nprint('INDEX')\nPY";
    expect(statusTarget(command)).toBe("python3 - <<'PY'");
    expect(statusTarget('cat <<-"EOF" > out.txt\nbody\nEOF')).toBe('cat <<-"EOF"');
    expect(statusTarget("bash <<EOS\necho hi\nEOS")).toBe("bash <<EOS");
  });

  it("marks a multi-line command that is not a heredoc as truncated", () => {
    expect(statusTarget("\n\ncd app &&\n  pnpm test\n")).toBe("cd app && …");
  });

  it("returns undefined for empty targets", () => {
    expect(statusTarget(undefined)).toBeUndefined();
    expect(statusTarget("  \n ")).toBeUndefined();
  });
});

const tool = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "dynamicToolCall",
  tool: name,
  status: "completed",
  success: true,
  arguments: {},
  contentItems: [],
  ...extra,
});
const read = (id: string, status = "completed") =>
  tool(id, "fs_read", {
    status,
    success: status === "completed" ? true : undefined,
    arguments: { path: `${id}.ts` },
  });

describe("activityRuns groups", () => {
  const shape = (runs: { key: string | null; items: Data[] }[]) =>
    runs.map((run) => [run.key, run.items.map((item) => item.id)]);
  it("merges every tool between two messages into one group", () => {
    const rows = [
      read("r1"),
      tool("s1", "search_files", { arguments: { pattern: "login" } }),
      tool("c1", "run_command", { arguments: { command: "ls" } }),
      tool("e1", "fs_write", { arguments: { path: "a.ts" } }),
      tool("x1", "lookup_ticket"),
    ];
    expect(shape(activityRuns(rows))).toEqual([["工具", ["r1", "s1", "c1", "e1", "x1"]]]);
  });
  it("keeps interleaved reasoning inside a tool burst while splitting at trailing reasoning and breaker rows", () => {
    const spawn = tool("a1", "agent_spawn");
    const rows = [
      { id: "g0", type: "reasoningGroup", items: [] },
      read("r1"),
      { id: "g1", type: "reasoningGroup", items: [] },
      read("r2"),
      { id: "g2", type: "reasoningGroup", items: [] },
      spawn,
      read("r3"),
    ];
    expect(shape(activityRuns(rows, (item) => item === spawn))).toEqual([
      [null, ["g0"]],
      ["工具", ["r1", "g1", "r2"]],
      [null, ["g2"]],
      [null, ["a1"]],
      ["工具", ["r3"]],
    ]);
  });
  it("extracts a single-line reasoning preview from summary or content fallback", () => {
    expect(
      reasoningPreview([
        { id: "r1", type: "reasoning", summary: [], content: ["\n**先检查目录结构**\n再读取配置"] },
      ]),
    ).toBe("先检查目录结构");
    expect(
      reasoningPreview([
        { id: "r2", type: "reasoning", summary: ["读取技能说明"], content: ["详细正文"] },
      ]),
    ).toBe("读取技能说明");
  });
  it("distinguishes confirmed workspace exhaustion from a narrower limit or an unknown outcome", () => {
    const failed = (reason: string, rootExhausted: boolean, outcome = "failed") =>
      tool("q", "run_command", {
        status: "failed",
        success: false,
        execution: { outcome },
        contentItems: [
          {
            type: "inputText",
            text: JSON.stringify({
              error: { code: "RESOURCE_EXHAUSTED", details: { reason, rootExhausted } },
            }),
          },
        ],
      });
    expect(toolPresentation(failed("RUNTIME_CUMULATIVE_OUTPUT_EXHAUSTED", true)).failureKind).toBe(
      "projectOutputLimit",
    );
    expect(toolPresentation(failed("SCOPE_CUMULATIVE_OUTPUT_EXHAUSTED", false)).failureKind).toBe(
      "scopeOutputLimit",
    );
    expect(
      toolPresentation(failed("FILE_OUTPUT_LIMIT_EXCEEDED", false)).failureKind,
    ).toBeUndefined();
    expect(
      toolPresentation(failed("RUNTIME_CUMULATIVE_OUTPUT_EXHAUSTED", true, "unknown")).failureKind,
    ).toBeUndefined();
  });
  it("classifies pre-execution INVALID_ARGUMENT and PERMISSION_DENIED failures distinctly", () => {
    const invalidArg = tool("t1", "run_command", {
      status: "failed",
      success: false,
      arguments: { command: "git status" },
      contentItems: [
        {
          type: "text",
          text: JSON.stringify({ error: { code: "INVALID_ARGUMENT", message: "bad" } }),
        },
      ],
    });
    const permDenied = tool("t2", "read_file", {
      status: "failed",
      success: false,
      arguments: { path: "/etc/hosts" },
      contentItems: [
        {
          type: "text",
          text: JSON.stringify({ error: { code: "PERMISSION_DENIED", message: "outside" } }),
        },
      ],
    });
    expect(toolPresentation(invalidArg).failureKind).toBe("invalidArguments");
    expect(toolPresentation(permDenied).failureKind).toBe("permissionDenied");
    expect(
      activityRunLabel({ key: "工具", items: [invalidArg, { ...invalidArg, id: "t3" }] }, t),
    ).toBe("参数无效");
    expect(
      activityRunLabel({ key: "工具", items: [permDenied, { ...permDenied, id: "t4" }] }, t),
    ).toBe("权限受限");
    expect(activityRunLabel({ key: "工具", items: [invalidArg, permDenied] }, t)).toBe(
      "参数无效，权限受限",
    );
    const denied = tool("t5", "run_command", {
      status: "failed",
      success: false,
      arguments: { command: "rm -rf /tmp/x" },
      contentItems: [
        {
          type: "text",
          text: JSON.stringify({
            error: { code: "PERMISSION_DENIED", message: "tool approval denied" },
          }),
        },
      ],
    });
    expect(activityRunLabel({ key: "工具", items: [denied, invalidArg] }, t)).toBe("已拒绝");
    expect(activityRunLabel({ key: "工具", items: [denied, { ...denied, id: "t6" }] }, t)).toBe(
      "已拒绝",
    );
  });
});

describe("activityRunLabel phrases", () => {
  const run = (...items: Data[]) => ({ key: "工具", items });
  it("orders phrases edit, other tools, explore, command", () => {
    expect(
      activityRunLabel(
        run(
          tool("c1", "run_command"),
          read("r1"),
          tool("w1", "browser_v1"),
          tool("e1", "fs_write", { arguments: { path: "a.ts" } }),
        ),
        t,
      ),
    ).toBe("已修改 1 个文件，已使用浏览器，已探索，已运行命令");
  });
  it("counts only distinct completed edited files", () => {
    const edit = (id: string, path: string, extra = {}) =>
      tool(id, "fs_write", { arguments: { path }, ...extra });
    expect(
      activityRunLabel(
        run(
          edit("e1", "a.ts"),
          edit("e2", "a.ts"),
          edit("e3", "b.ts"),
          edit("e4", "c.ts", { status: "inProgress", success: undefined }),
        ),
        t,
      ),
    ).toBe("已修改 2 个文件");
  });
  it("stays past tense while a child is still running", () => {
    expect(activityRunLabel(run(read("a"), read("b", "inProgress")), t)).toBe("已探索");
  });
  it("omits intermediate failure counts from the group heading", () => {
    const failed = tool("c2", "run_command", { success: false, execution: { exitCode: 1 } });
    expect(activityRunLabel(run(read("a"), tool("c1", "run_command"), failed), t)).toBe(
      "已探索，已运行命令",
    );
  });
});

describe("toolPresentation approval", () => {
  it("does not call a command running while it waits for approval", () => {
    const pending = tool("c", "run_command", {
      status: "inProgress",
      arguments: { argv: ["npm", "view", "vitest", "version"] },
    });
    expect(toolPresentation(pending).running).toBe(true);
    const awaiting = toolPresentation({ ...pending, awaitingApproval: true });
    expect(awaiting.running).toBe(false);
    expect(awaiting.state).toBe("awaiting");
  });
});

describe("toolPresentation targets", () => {
  it("never falls back to the internal tool name", () => {
    expect(toolPresentation(tool("l", "fs_list")).detail).toBe("");
    expect(toolPresentation(tool("l", "fs_list")).label).toBe("列出目录");
    expect(toolPresentation(tool("p", "plan_read")).detail).toBe("");
    expect(toolPresentation(tool("x", "lookup_ticket")).detail).toBe("");
  });
  it("names the skill a skill read opened", () => {
    const skill = tool("k", "skill_read", {
      arguments: { skill: { id: "review", revision: "3" }, resource: "SKILL.md" },
    });
    expect(toolPresentation(skill).detail).toBe("review · SKILL.md");
  });
  it("exposes the exit code of a failed command", () => {
    const failed = tool("c", "run_command", { success: false, execution: { exitCode: 2 } });
    expect(toolPresentation(failed)).toMatchObject({ failed: true, exitCode: 2 });
  });
});

describe("built-in file activities", () => {
  const probe = (tool = "fs_stat", code = "NOT_FOUND") => ({
    type: "dynamicToolCall",
    tool,
    status: "failed",
    success: false,
    arguments: { path: "package.json" },
    contentItems: [{ type: "inputText", text: JSON.stringify({ error: { code } }) }],
  });
  it("keeps a missing stat in details and counts other failed operations", () => {
    const missing = probe();
    expect(toolPresentation(missing).failed).toBe(true);
    expect(toolActionText(missing, "done", t)).toBe("已检查文件状态");
    expect(executionOutcome([missing], "completed").failures).toBe(0);
    expect(executionOutcome([missing], "failed").failures).toBe(1);
    const items = [missing, probe("fs_stat", "PERMISSION_DENIED"), probe("read_file")];
    expect(executionOutcome(items, "completed").failures).toBe(2);
    expect(activityRunLabel({ key: "工具", items }, t, "completed")).toBe("已探索");
  });
  it("ignores deferred fs_stat NOT_FOUND previews on completed turns while counting other failures", () => {
    const deferred = (id: string, code: string) => ({
      id,
      type: "historyDeferred",
      originalType: "dynamicToolCall",
      preview: {
        id,
        type: "dynamicToolCall",
        tool: "fs_stat",
        status: "failed",
        success: false,
        arguments: { path: "src/AGENTS.md" },
        contentItems: [{ type: "inputText", text: JSON.stringify({ error: { code } }) }],
      },
    });
    const segments = executionSegments(
      [deferred("stat-1", "NOT_FOUND"), deferred("stat-2", "NOT_FOUND")],
      "completed",
    );
    const items = segments.flatMap((segment) => segment.items ?? []);
    expect(executionOutcome(items, "completed").failures).toBe(0);
    expect(activityRunLabel({ key: "工具", items }, t, "completed")).toBe("已探索");
    const withDenied = executionSegments(
      [deferred("stat-1", "NOT_FOUND"), deferred("stat-denied", "PERMISSION_DENIED")],
      "completed",
    ).flatMap((segment) => segment.items ?? []);
    expect(executionOutcome(withDenied, "completed").failures).toBe(1);
    expect(activityRunLabel({ key: "工具", items: withDenied }, t, "completed")).toBe("已探索");
  });
  it("counts distinct paths across a batch and its native child calls", () => {
    const items = [
      {
        tool: "edit_files",
        status: "completed",
        success: true,
        arguments: { files: [{ path: "a.md" }, { path: "b.md" }] },
      },
      { tool: "fs_apply_patches", status: "completed", success: true, arguments: { path: "a.md" } },
    ];
    expect(activityRunLabel({ key: "工具", items }, t)).toBe("已修改 2 个文件");
  });
});

describe("Timeline notice anchoring", () => {
  const tool = (id: string, name = "run_command", extra: Data = {}) => ({
    id,
    type: "dynamicToolCall",
    tool: name,
    status: "completed",
    success: true,
    arguments: { command: `echo ${id}` },
    contentItems: [],
    ...extra,
  });

  it("places mid-turn compaction inline inside TurnProgress without drifting to the tail", () => {
    const turn = {
      id: "turn-1",
      status: "inProgress",
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "go" }] },
        tool("t1"),
        tool("t2"),
      ],
      trace: {
        activities: [{ id: "c1", kind: "compaction", status: "completed", afterItemId: "t1" }],
      },
    };
    const segments = executionSegments(turn.items, turn.status, turnTimelineNotices(turn));
    expect(segments.map((s) => s.id)).toEqual([
      "u1",
      "execution:t1",
      "compaction:c1",
      "execution:t2",
    ]);
    const groups = progressGroups(segments, turn.id);
    expect(groups.map((g) => [g.progress, g.entries.map((e) => e.item.id)])).toEqual([
      [false, ["u1"]],
      [true, ["execution:t1", "compaction:c1", "execution:t2"]],
    ]);
  });

  it("keeps pre-progress compaction outside TurnProgress and snaps hidden/merged anchors", () => {
    const runStart = tool("run-1", "run_command", {
      contentItems: [
        { type: "inputText", text: JSON.stringify({ processId: "p1", state: "running" }) },
      ],
    });
    const runPoll = tool("poll-1", "read_process", {
      arguments: { processId: "p1" },
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({ processId: "p1", state: "exited", exitCode: 0 }),
        },
      ],
    });
    const turn = {
      id: "turn-2",
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "go" }] },
        runStart,
        runPoll,
        { id: "mc-1", type: "modelContext", value: {} },
        tool("t2"),
        { id: "a1", type: "agentMessage", phase: "final_answer", text: "done" },
      ],
      trace: {
        activities: [
          { id: "c0", kind: "compaction", status: "completed", afterItemId: "u1" },
          { id: "c1", kind: "compaction", status: "completed", afterItemId: "poll-1" },
          { id: "c2", kind: "compaction", status: "completed", afterItemId: "mc-1" },
        ],
      },
    };
    const segments = executionSegments(turn.items, turn.status, turnTimelineNotices(turn));
    expect(segments.map((s) => s.id)).toEqual([
      "u1",
      "compaction:c0",
      "execution:run-1",
      "compaction:c1",
      "compaction:c2",
      "execution:t2",
      "a1",
    ]);
    const groups = progressGroups(segments, turn.id);
    expect(groups.map((g) => [g.progress, g.entries.map((e) => e.item.id)])).toEqual([
      [false, ["u1"]],
      [false, ["compaction:c0"]],
      [true, ["execution:run-1", "compaction:c1", "compaction:c2", "execution:t2"]],
      [false, ["a1"]],
    ]);
  });

  it("omits notices anchored to unloaded or historyOmitted pages and waits for the true first userMessage on legacy notices", () => {
    const turn = {
      id: "turn-3",
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "go" }] },
        { id: "omitted-1", type: "dynamicToolCall", historyOmitted: true },
        tool("t2"),
        { id: "a1", type: "agentMessage", phase: "final_answer", text: "done" },
      ],
      trace: {
        activities: [
          {
            id: "c-unloaded",
            kind: "compaction",
            status: "completed",
            afterItemId: "older-page-item",
          },
          { id: "c-omitted", kind: "compaction", status: "completed", afterItemId: "omitted-1" },
          { id: "c-legacy", kind: "compaction", status: "completed" },
        ],
      },
    };
    const segments = executionSegments(turn.items, turn.status, turnTimelineNotices(turn));
    expect(segments.map((s) => s.id)).toEqual([
      "u1",
      "compaction:c-legacy",
      "execution:omitted-1",
      "a1",
    ]);

    const withSecondUserOnly = {
      id: "turn-3b",
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", historyOmitted: true },
        { id: "u2", type: "userMessage", content: [{ type: "text", text: "steer" }] },
        tool("t2"),
        { id: "a1", type: "agentMessage", phase: "final_answer", text: "done" },
      ],
      trace: {
        activities: [{ id: "c-legacy", kind: "compaction", status: "completed" }],
      },
    };
    expect(
      executionSegments(
        withSecondUserOnly.items,
        withSecondUserOnly.status,
        turnTimelineNotices(withSecondUserOnly),
      ).map((s) => s.id),
    ).toEqual(["u1", "u2", "execution:t2", "a1"]);

    const gapBeforeSecondUser = {
      id: "turn-3c",
      status: "completed",
      items: [
        { id: "gap-1", type: "historyPageGap", topologyKnown: false },
        { id: "u2", type: "userMessage", content: [{ type: "text", text: "steer" }] },
        { id: "a1", type: "agentMessage", phase: "final_answer", text: "done" },
      ],
      trace: {
        activities: [{ id: "c-legacy", kind: "compaction", status: "completed" }],
      },
    };
    expect(
      executionSegments(
        gapBeforeSecondUser.items,
        gapBeforeSecondUser.status,
        turnTimelineNotices(gapBeforeSecondUser),
      ).map((s) => s.id),
    ).toEqual(["gap-1", "u2", "a1"]);

    const deferredFirstUser = {
      id: "turn-3d",
      status: "completed",
      items: [
        { id: "u1", type: "historyDeferred", originalType: "userMessage", totalBytes: 200000 },
        { id: "u2", type: "userMessage", content: [{ type: "text", text: "steer" }] },
        { id: "a1", type: "agentMessage", phase: "final_answer", text: "done" },
      ],
      trace: {
        activities: [{ id: "c-legacy", kind: "compaction", status: "completed" }],
      },
    };
    expect(
      executionSegments(
        deferredFirstUser.items,
        deferredFirstUser.status,
        turnTimelineNotices(deferredFirstUser),
      ).map((s) => s.id),
    ).toEqual(["u1", "compaction:c-legacy", "u2", "a1"]);

    // 首次打开截断在同一轮中间时（complete=false、尚未产生 historyPageGap），无锚点旧提示等待回读，不挂到第二条输入。
    const initialTruncatedMidTurn = {
      id: "turn-3e",
      status: "completed",
      items: [
        { id: "u2", type: "userMessage", content: [{ type: "text", text: "steer" }] },
        { id: "a1", type: "agentMessage", phase: "final_answer", text: "done" },
      ],
      trace: {
        activities: [{ id: "c-legacy", kind: "compaction", status: "completed" }],
      },
    };
    expect(
      executionSegments(
        initialTruncatedMidTurn.items,
        initialTruncatedMidTurn.status,
        turnTimelineNotices(initialTruncatedMidTurn),
        { turnStartIncomplete: true },
      ).map((s) => s.id),
    ).toEqual(["u2", "a1"]);
  });

  it("shows fork pre-turn compaction only when checkpoint evidence precedes local turns and never misplaces legacy post-turn compactions", () => {
    const forkBase = { conversation: { kind: "fork" } };
    expect(hasForkPreTurnCompaction({ ...forkBase, turns: [] })).toBe(false);
    expect(
      hasForkPreTurnCompaction({
        ...forkBase,
        contextCheckpoint: { compactions: 1, throughItemId: "parent-a1" },
        turns: [],
      }),
    ).toBe(true);
    // 本地轮次发起第二次压缩处于 running 或 failed 时，checkpoint 仍停在继承项 parent-a1，前置压缩提示保持可见。
    expect(
      hasForkPreTurnCompaction({
        ...forkBase,
        contextCheckpoint: { compactions: 1, throughItemId: "parent-a1" },
        turns: [
          {
            id: "local-1",
            status: "inProgress",
            items: [{ id: "local-u1", type: "userMessage" }],
            trace: { activities: [{ id: "c2", kind: "compaction", status: "running" }] },
          },
        ],
      }),
    ).toBe(true);
    expect(
      hasForkPreTurnCompaction({
        ...forkBase,
        contextCheckpoint: { compactions: 1, throughItemId: "parent-a1" },
        turns: [
          {
            id: "local-1",
            status: "completed",
            items: [{ id: "local-u1", type: "userMessage" }],
            trace: { activities: [{ id: "c2", kind: "compaction", status: "failed" }] },
          },
        ],
      }),
    ).toBe(true);
    // 升级回归：旧版分支在首个本地轮次结束后做过无 trace 的手动压缩（throughItemId 指向本地消息），绝不误报在首次本地发言之前。
    expect(
      hasForkPreTurnCompaction({
        ...forkBase,
        contextCheckpoint: { compactions: 1, throughItemId: "local-a1" },
        turns: [
          {
            id: "local-1",
            status: "completed",
            items: [
              { id: "local-u1", type: "userMessage" },
              { id: "local-a1", type: "agentMessage", phase: "final_answer", text: "done" },
            ],
            trace: { activities: [] },
          },
        ],
      }),
    ).toBe(false);
    // 已有本地压缩推进了 checkpoint（throughItemId 在本地轮次内）时不重复在前置位置展示。
    expect(
      hasForkPreTurnCompaction({
        ...forkBase,
        contextCheckpoint: { compactions: 1, throughItemId: "local-t1" },
        turns: [
          {
            id: "local-1",
            status: "completed",
            items: [{ id: "local-t1", type: "dynamicToolCall" }],
            trace: { activities: [{ id: "c1", kind: "compaction", status: "completed" }] },
          },
        ],
      }),
    ).toBe(false);
  });

  it("keeps TurnProgress group id stable when a page holding userMessage and outer compaction is evicted", () => {
    const trace = {
      activities: [{ id: "c0", kind: "compaction", status: "completed", afterItemId: "u1" }],
    };
    const loadedTurn = {
      id: "turn-evict",
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "go" }] },
        tool("t1"),
        { id: "a1", type: "agentMessage", phase: "final_answer", text: "done" },
      ],
      trace,
    };
    const evictedTurn = {
      ...loadedTurn,
      items: [
        { id: "u1", type: "userMessage", historyOmitted: true },
        tool("t1"),
        { id: "a1", type: "agentMessage", phase: "final_answer", text: "done" },
      ],
    };
    const loadedGroups = progressGroups(
      executionSegments(loadedTurn.items, loadedTurn.status, turnTimelineNotices(loadedTurn)),
      loadedTurn.id,
    );
    const evictedGroups = progressGroups(
      executionSegments(evictedTurn.items, evictedTurn.status, turnTimelineNotices(evictedTurn)),
      evictedTurn.id,
    );
    const loadedProgressId = loadedGroups.find((g) => g.progress)?.id;
    const evictedProgressId = evictedGroups.find((g) => g.progress)?.id;
    expect(loadedProgressId).toBe("progress:u1");
    expect(evictedProgressId).toBe(loadedProgressId);
  });

  it("splits post-delivery compaction into trailingNotices for text, deferred long reply, and media-only turns", () => {
    const compactAfter = (afterItemId: string) => ({
      trace: {
        activities: [{ id: "c-manual", kind: "compaction", status: "completed", afterItemId }],
      },
    });
    const textTurn = {
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "go" }] },
        { id: "a1", type: "agentMessage", phase: "final_answer", text: "done" },
      ],
      ...compactAfter("a1"),
    };
    const textAll = executionSegments(
      textTurn.items,
      textTurn.status,
      turnTimelineNotices(textTurn),
    );
    const textSplit = splitTurnTrailingNotices(textAll, textTurn.status, textTurn.items[1]);
    expect(textSplit.segments.map((s) => s.id)).toEqual(["u1", "a1"]);
    expect(textSplit.trailingNotices.map((s) => s.id)).toEqual(["compaction:c-manual"]);

    const deferredTurn = {
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "go" }] },
        { id: "a-long", type: "historyDeferred", originalType: "agentMessage", totalBytes: 200000 },
      ],
      ...compactAfter("a-long"),
    };
    const deferredAll = executionSegments(
      deferredTurn.items,
      deferredTurn.status,
      turnTimelineNotices(deferredTurn),
    );
    const deferredSplit = splitTurnTrailingNotices(deferredAll, deferredTurn.status);
    expect(deferredSplit.segments.map((s) => s.id)).toEqual(["u1", "a-long"]);
    expect(deferredSplit.trailingNotices.map((s) => s.id)).toEqual(["compaction:c-manual"]);

    const mediaTurn = {
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "draw" }] },
        { id: "m1", type: "agentMedia", modality: "image", media: { uri: "areal://blob/1" } },
      ],
      ...compactAfter("m1"),
    };
    const mediaAll = executionSegments(
      mediaTurn.items,
      mediaTurn.status,
      turnTimelineNotices(mediaTurn),
    );
    const mediaSplit = splitTurnTrailingNotices(mediaAll, mediaTurn.status);
    expect(mediaSplit.segments.map((s) => s.id)).toEqual(["u1", "m1"]);
    expect(mediaSplit.trailingNotices.map((s) => s.id)).toEqual(["compaction:c-manual"]);
  });

  it("reports running compaction in activityLabel", () => {
    const project = { state: { connected: true, threads: { t: { executionConnected: true } } } };
    expect(
      activityLabel(project, "t", {
        status: "inProgress",
        items: [{ id: "r1", type: "reasoning", summary: ["thinking"] }],
        trace: { activities: [{ id: "c1", kind: "compaction", status: "running" }] },
      }),
    ).toBe("正在压缩上下文…");
  });

  it("formats built-in tool_program/tool_search cleanly, separates user approval denial from failures, and omits awaiting tools from past-tense summaries", () => {
    const prog = {
      type: "dynamicToolCall",
      tool: "tool_program",
      status: "completed",
      success: true,
    };
    const search = {
      type: "dynamicToolCall",
      tool: "tool_search",
      status: "completed",
      success: true,
    };
    expect(toolActionText(prog, "done", t)).toBe("已批量执行操作");
    expect(toolActionText(search, "done", t)).toBe("已查找工具");
    expect(activityRunLabel({ key: "工具", items: [prog, search] }, t, "completed")).not.toContain(
      "tool_program",
    );

    const awaitingEdit = {
      type: "dynamicToolCall",
      tool: "edit_file",
      status: "inProgress",
      awaitingApproval: true,
      arguments: { path: "src/math.ts" },
    };
    expect(activityRunLabel({ key: "工具", items: [awaitingEdit] }, t, "inProgress")).toBe(
      "等待你批准",
    );
    expect(activityRunLabel({ key: "工具", items: [search, awaitingEdit] }, t, "inProgress")).toBe(
      "已探索",
    );

    const userDenied = {
      type: "dynamicToolCall",
      tool: "run_command",
      status: "failed",
      success: false,
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({
            error: { code: "PERMISSION_DENIED", message: "tool approval denied" },
          }),
        },
      ],
    };
    expect(toolPresentation(userDenied)).toMatchObject({
      failed: false,
      state: "denied",
      status: "已拒绝",
    });
    expect(executionOutcome([userDenied], "completed").failures).toBe(0);
    expect(activityRunLabel({ key: "工具", items: [userDenied] }, t, "completed")).toBe("已拒绝");
  });

  it("keeps an interrupted prose-only turn's partial commentary reply outside TurnProgress and uses settled stop copy", () => {
    const groups = progressGroups(
      [
        { id: "u1", type: "userMessage" },
        { id: "a1", type: "agentMessage", phase: "commentary", text: "部分输出" },
      ],
      "turn-interrupted",
      undefined,
      "a1",
    );
    expect(groups.some((group) => group.progress)).toBe(false);
    expect(
      hasTraceProgressSteps({
        status: "interrupted",
        trace: { activities: [{ id: "m1", kind: "model", label: "demo", status: "unknown" }] },
      }),
    ).toBe(false);
    expect(t("chat.timeline.interruption.stop")).toBe("本轮已停止。");
  });
});

describe("normalizeCommandPreview and reasoning fragment filtering", () => {
  it("strips shell wrappers, workspace cd, env setup, and sleep prefixes while preserving core command", () => {
    expect(
      normalizeCommandPreview(
        'cd /workspace/project/01 && source env.sh\nBK=$PWD/books/$B "$PY" -B bin/reader.py export',
      ),
    ).toBe('"$PY" -B bin/reader.py export');
    expect(
      normalizeCommandPreview(
        'bash -c "cd /workspace/project/01 && export PICBOOK_SHELL=/usr/local/bin/picbook && python3.13 bin/reader.py dev"',
      ),
    ).toBe("python3.13 bin/reader.py dev");
    expect(
      normalizeCommandPreview(
        "bash -c cd /workspace/project/01 && export PICBOOK_SHELL=/usr/local/bin/picbook && python3.13 bin/reader.py dev",
      ),
    ).toBe("python3.13 bin/reader.py dev");
    expect(
      normalizeCommandPreview(
        `sleep 8; code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:8891/framework/index.html"); echo "$code"`,
      ),
    ).toBe(`curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:8891/framework/index.html"`);
    expect(normalizeCommandPreview("python3 - <<'PY'\nimport os\nprint(1)\nPY")).toBe(
      "python3 - <<'PY'",
    );
    expect(normalizeCommandPreview("cd /tmp")).toBe("cd /tmp");
    expect(normalizeCommandPreview("git status --short")).toBe("git status --short");
  });

  it("exposes normalized displayDetail on command tools while retaining raw detail for hover hints", () => {
    const raw =
      'bash -c "cd /workspace/project && export MODE=dev && python3.13 bin/reader.py dev"';
    const cmdView = toolPresentation({
      id: "c1",
      type: "dynamicToolCall",
      tool: "run_command",
      status: "completed",
      success: true,
      arguments: { command: raw },
      contentItems: [],
    });
    expect(cmdView.detail).toBe(raw);
    expect(cmdView.displayDetail).toBe("python3.13 bin/reader.py dev");
    expect(cmdView.commandTarget).toBe(true);

    const svcView = toolPresentation({
      id: "s1",
      type: "dynamicToolCall",
      tool: "development_service_start",
      status: "completed",
      success: false,
      arguments: { command: raw },
      contentItems: [],
    });
    expect(svcView.displayDetail).toBe("python3.13 bin/reader.py dev");
    expect(svcView.detail).toBe(raw);
  });

  it("flags single-word interrupted fragments without hiding real reasoning or page gaps", () => {
    expect(isTruncatedReasoningFragment([{ id: "r1", type: "reasoning", content: ["The"] }])).toBe(
      true,
    );
    expect(isTruncatedReasoningFragment([{ id: "r2", type: "reasoning", content: ["  "] }])).toBe(
      true,
    );
    expect(
      isTruncatedReasoningFragment([
        { id: "r3", type: "reasoning", content: ["Check the preview server logs next."] },
      ]),
    ).toBe(false);
    expect(isTruncatedReasoningFragment([{ id: "r4", type: "reasoning", content: ["继续"] }])).toBe(
      false,
    );
    expect(
      isTruncatedReasoningFragment([
        { id: "r5", type: "reasoning", content: ["The"] },
        { id: "gap", type: "historyPageGap", topologyKnown: true },
      ]),
    ).toBe(false);
  });
});

describe("processItems with omitted history tails", () => {
  const asyncCommand = (stateOrStatus: Record<string, unknown>) => ({
    id: "cmd-async",
    type: "dynamicToolCall",
    tool: "run_command",
    status: "completed",
    success: true,
    arguments: { command: "python3 bin/doctor.py" },
    contentItems: [
      { type: "inputText", text: JSON.stringify({ processId: "p-1", ...stateOrStatus }) },
    ],
  });

  it("does not fabricate unsettled or running state when follow-up read_process is behind an omitted history tail", () => {
    const projected = processItems(
      [
        asyncCommand({ commandStatus: "running", cleanupConfirmed: false }),
        { id: "read-proc-evicted", type: "dynamicToolCall", historyOmitted: true },
      ],
      "completed",
    );
    expect(projected[0].processDeferredSettlement).toBe(true);
    expect(projected[0].processUnsettled).toBe(false);
    expect(toolPresentation(projected[0]).state).toBe("completed");
    expect(toolPresentation(projected[0]).running).toBe(false);
    expect(executionOutcome(projected, "completed").unfinished).toBe(false);
  });

  it("still marks genuine Core unknown state as unsettled even when subsequent history is omitted", () => {
    const projected = processItems(
      [
        asyncCommand({ state: "unknown", commandStatus: "running" }),
        { id: "later-evicted", type: "dynamicToolCall", historyOmitted: true },
      ],
      "completed",
    );
    expect(projected[0].processUnsettled).toBe(true);
    expect(toolPresentation(projected[0]).state).toBe("unsettled");
  });

  it("still marks a running command without follow-up as unsettled when no subsequent history is omitted", () => {
    const projected = processItems(
      [asyncCommand({ commandStatus: "running", cleanupConfirmed: false })],
      "completed",
    );
    expect(projected[0].processUnsettled).toBe(true);
    expect(toolPresentation(projected[0]).state).toBe("unsettled");
  });

  it("resolves latest settled status for a spawned child from parent wait receipts", () => {
    const thread = {
      turns: [
        {
          id: "t1",
          items: [
            {
              id: "w1",
              type: "dynamicToolCall",
              tool: "agent_wait_any",
              status: "completed",
              success: true,
              contentItems: [
                {
                  type: "inputText",
                  text: JSON.stringify({
                    completed: [
                      { threadId: "child-ok", settled: true, timedOut: false, status: "completed" },
                      { threadId: "child-fail", settled: true, timedOut: false, status: "failed" },
                      {
                        threadId: "child-timeout",
                        settled: false,
                        timedOut: true,
                        status: "completed",
                      },
                    ],
                  }),
                },
              ],
            },
          ],
        },
      ],
    };
    expect(agentSettledStatusOf(thread, "child-ok")).toBe("completed");
    expect(agentSettledStatusOf(thread, "child-fail")).toBe("failed");
    expect(agentSettledStatusOf(thread, "child-timeout")).toBeUndefined();
  });
});

describe("inline <think> projection", () => {
  it("splits leading <think> blocks from visible text while keeping mid-message literal tags", () => {
    expect(splitInlineThinking("<think>\nstep 1\n</think>\nI'll set up the skeleton.")).toEqual({
      thinking: ["step 1"],
      visible: "I'll set up the skeleton.",
    });
    expect(splitInlineThinking(" \n<think>first</think>\n<think>second</think>\nDone.")).toEqual({
      thinking: ["first", "second"],
      visible: "Done.",
    });
    expect(splitInlineThinking("<think>\nonly thinking\n</think>")).toEqual({
      thinking: ["only thinking"],
      visible: "",
    });
    expect(splitInlineThinking("Literal <think>example</think> in the middle")).toBeNull();
    expect(splitInlineThinking("<think>still running</thi", true)).toEqual({
      thinking: ["still running"],
      visible: "",
    });
    expect(splitInlineThinking("<thi", true)).toEqual({
      thinking: [],
      visible: "",
    });
    expect(splitInlineThinking("<thi", false)).toBeNull();
  });

  it("keeps tool calls grouped across pure-<think> commentary and absorbs thinking into reasoning", () => {
    const items = [
      {
        id: "t1",
        type: "dynamicToolCall",
        tool: "edit_files",
        status: "completed",
        success: true,
        arguments: { files: [{ path: "a.txt" }] },
      },
      {
        id: "m1",
        type: "agentMessage",
        phase: "commentary",
        text: "<think>\nFirst, the parent directory is needed.\n</think>",
      },
      {
        id: "t2",
        type: "dynamicToolCall",
        tool: "run_command",
        status: "completed",
        success: true,
        arguments: { command: "mkdir -p work" },
      },
      {
        id: "m2",
        type: "agentMessage",
        phase: "commentary",
        text: "<think>\nNow retry edit_files.\n</think>\nReady to write.",
      },
    ];
    const segments = executionSegments(items, "inProgress");
    expect(segments.map((segment) => segment.type)).toEqual(["executionGroup", "agentMessage"]);
    expect(segments[1].id).toBe("m2");
    expect(segments[1].text).toBe("Ready to write.");

    const rows = timelineItems(segments[0].items);
    const runs = activityRuns(rows);
    expect(runs).toHaveLength(2);
    expect(runs[0].key).toBe("工具");
    expect(runs[0].items.map((item) => item.type)).toEqual([
      "dynamicToolCall",
      "reasoningGroup",
      "dynamicToolCall",
    ]);
    expect(runs[1].items[0].type).toBe("reasoningGroup");
  });

  it("routes final_answer leading <think> into TurnProgress and reports thinking while streaming", () => {
    const completedItems = [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "hi" }] },
      {
        id: "f1",
        type: "agentMessage",
        phase: "final_answer",
        text: "<think>private draft</think>\nClean final reply.",
      },
    ];
    const segments = executionSegments(completedItems, "completed");
    const groups = progressGroups(segments, "turn-1", undefined, "f1");
    expect(
      groups.map((group) => ({
        progress: group.progress,
        types: group.entries.map((e) => e.item.type),
      })),
    ).toEqual([
      { progress: false, types: ["userMessage"] },
      { progress: true, types: ["executionGroup"] },
      { progress: false, types: ["agentMessage"] },
    ]);
    expect(groups[2].entries[0].item.text).toBe("Clean final reply.");

    const streamingLabel = activityLabel(
      { state: { connected: true, threads: { th: { executionConnected: true } } } },
      "th",
      {
        id: "turn-2",
        status: "inProgress",
        items: [
          {
            id: "m-stream",
            type: "agentMessage",
            phase: "commentary",
            text: "<think>checking files...",
          },
        ],
      },
    );
    expect(streamingLabel).toBe("正在思考…");
  });

  it("preserves anchored timeline notices after a pure-<think> agentMessage", () => {
    const items = [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "go" }] },
      {
        id: "m-only-think",
        type: "agentMessage",
        phase: "commentary",
        text: "<think>checking context</think>",
      },
      { id: "f1", type: "agentMessage", phase: "final_answer", text: "done" },
    ];
    const notices = turnTimelineNotices({
      id: "turn-notice",
      items,
      trace: {
        activities: [
          { id: "c1", kind: "compaction", status: "completed", afterItemId: "m-only-think" },
        ],
      },
    });
    const segments = executionSegments(items, "completed", notices);
    expect(segments.map((s) => s.type)).toEqual([
      "userMessage",
      "executionGroup",
      "timelineNotice",
      "agentMessage",
    ]);
  });

  it("never reports '已修改文件' when all edit_files/fs_create calls failed with CONFLICT", () => {
    const failedEditFiles = {
      id: "e1",
      type: "dynamicToolCall",
      tool: "edit_files",
      status: "failed",
      success: false,
      arguments: { files: [{ path: "workspace://scratch/probe.py", text: "x" }] },
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({
            allApplied: false,
            files: [
              {
                index: 0,
                path: "workspace://scratch/probe.py",
                status: "FAILED",
                receipt: {
                  data: { error: { code: "CONFLICT", message: "file already exists" } },
                },
              },
            ],
          }),
        },
      ],
    };
    const failedCreate = {
      id: "e2",
      type: "dynamicToolCall",
      tool: "fs_create",
      status: "failed",
      success: false,
      arguments: { path: "workspace://scratch/probe.py", text: "x" },
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({
            error: { code: "CONFLICT", message: "file already exists" },
          }),
        },
      ],
    };
    expect(activityRunLabel({ key: "工具", items: [failedEditFiles, failedCreate] }, t)).toBe(
      "失败",
    );
    const enIntl = createIntl({ locale: "en", messages: catalogs.en });
    const tEn: Translate = (id, values) => enIntl.formatMessage({ id }, values);
    expect(activityRunLabel({ key: "工具", items: [failedEditFiles, failedCreate] }, tEn)).toBe(
      "Failed",
    );

    // 混合了成功的探索与全部失败的编辑时，只显示真实发生的阶段，不伪报“已修改文件”。
    const explored = {
      id: "r1",
      type: "dynamicToolCall",
      tool: "read_file",
      status: "completed",
      success: true,
      arguments: { path: "README.md" },
      contentItems: [],
    };
    expect(activityRunLabel({ key: "工具", items: [explored, failedEditFiles] }, t)).toBe("已探索");

    // 部分成功的 edit_files 只统计回执为 APPLIED 的文件数。
    const partialEditFiles = {
      id: "e3",
      type: "dynamicToolCall",
      tool: "edit_files",
      status: "failed",
      success: false,
      arguments: {
        files: [
          { path: "src/a.ts", text: "a" },
          { path: "src/b.ts", text: "b" },
          { path: "src/c.ts", text: "c" },
        ],
      },
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({
            allApplied: false,
            files: [
              { index: 0, path: "src/a.ts", status: "APPLIED" },
              { index: 1, path: "src/b.ts", status: "FAILED" },
              { index: 2, path: "src/c.ts", status: "NOT_RUN" },
            ],
          }),
        },
      ],
    };
    expect(activityRunLabel({ key: "工具", items: [partialEditFiles] }, t)).toBe("已修改 1 个文件");
  });

  it("memoizes processItems for stable array references while invalidating on tail updates", () => {
    const items = [
      {
        id: "cmd-1",
        type: "dynamicToolCall",
        tool: "run_command",
        status: "completed",
        success: true,
        arguments: { command: "echo ok" },
        contentItems: [
          { type: "inputText", text: JSON.stringify({ exitCode: 0, state: "exited" }) },
        ],
      },
      { id: "m-1", type: "agentMessage", phase: "commentary", text: "<think>step 1</think>" },
    ];
    const first = processItems(items, "inProgress");
    const second = processItems(items, "inProgress");
    expect(second).toBe(first);
    const updated = [...items, { id: "m-2", type: "agentMessage", text: "done" }];
    const third = processItems(updated, "completed");
    expect(third).not.toBe(first);
    expect(third.at(-1)?.text).toBe("done");
  });

  it("preserves settled prefix object references in processItems when only the tail agentMessage streams", () => {
    const settledCommentary = {
      id: "m-0",
      type: "agentMessage",
      phase: "commentary",
      text: "<think>initial plan</think>\nStep 0 done.",
    };
    const settledTool = {
      id: "cmd-1",
      type: "dynamicToolCall",
      tool: "run_command",
      status: "completed",
      success: true,
      arguments: { command: "echo ok" },
      contentItems: [{ type: "inputText", text: JSON.stringify({ exitCode: 0, state: "exited" }) }],
    };
    const frame1 = processItems(
      [
        settledCommentary,
        settledTool,
        { id: "m-stream", type: "agentMessage", phase: "commentary", text: "Hello" },
      ],
      "inProgress",
    );
    const frame2 = processItems(
      [
        settledCommentary,
        settledTool,
        { id: "m-stream", type: "agentMessage", phase: "commentary", text: "Hello world" },
      ],
      "inProgress",
    );
    expect(frame2.length).toBe(frame1.length);
    for (let i = 0; i < frame1.length - 1; i += 1) {
      expect(frame2[i]).toBe(frame1[i]);
    }
    expect(frame2.at(-1)?.text).toBe("Hello world");
  });

  it("caps single-line reasoningPreview length for very long unwrapped thoughts", () => {
    const hugeLine = "Analyzing layout constraints and rendering throughput. ".repeat(100);
    const preview = reasoningPreview([
      { id: "r-huge", type: "reasoning", summary: [], content: [hugeLine] },
    ]);
    expect(preview).toBeDefined();
    expect(preview!.length).toBeLessThanOrEqual(240);
    expect(preview!.startsWith("Analyzing layout constraints")).toBe(true);
  });
});

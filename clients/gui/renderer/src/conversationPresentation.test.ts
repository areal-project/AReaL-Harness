import { createIntl } from "react-intl";
import { catalogs } from "./i18n/messages.js";
import type { Translate } from "./i18n/IntlProvider.js";
import { describe, expect, it } from "vite-plus/test";
import type { Data } from "./services.js";
import {
  activityRunLabel,
  executionOutcome,
  toolActionText,
  executionSegments,
  progressGroups,
  activityRuns,
  timelineItems,
  statusTarget,
  toolPresentation,
  additionalSettlementMessages,
  turnSettlementMessage,
} from "./conversationPresentation.js";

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
  it("splits at reasoning groups and breaker rows", () => {
    const spawn = tool("a1", "agent_spawn");
    const rows = [read("r1"), { id: "g1", type: "reasoningGroup", items: [] }, read("r2"), spawn];
    expect(shape(activityRuns(rows, (item) => item === spawn))).toEqual([
      ["工具", ["r1"]],
      [null, ["g1"]],
      ["工具", ["r2"]],
      [null, ["a1"]],
    ]);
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
  it("states failures after the phrases", () => {
    const failed = tool("c2", "run_command", { success: false, execution: { exitCode: 1 } });
    expect(activityRunLabel(run(read("a"), tool("c1", "run_command"), failed), t)).toBe(
      "已探索，已运行命令 · 1 个失败",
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
    expect(activityRunLabel({ key: "工具", items }, t, "completed")).toBe("已探索 · 2 个失败");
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
    expect(activityRunLabel({ key: "工具", items: withDenied }, t, "completed")).toBe(
      "已探索 · 1 个失败",
    );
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

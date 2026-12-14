import { describe, expect, it } from "vite-plus/test";
import { turnPresentation } from "./turnPresentation.js";

const thread = { id: "thread" };

describe("turn presentation", () => {
  it("retains the raw settlement and partial text without inferring a completed summary", () => {
    const view = turnPresentation(
      {},
      thread,
      {
        id: "paused",
        status: "interrupted",
        interruption: "userPause",
        items: [{ id: "partial", type: "agentMessage", phase: "commentary", text: "partial" }],
      },
      false,
    );
    expect(view.settlementMessage).toBe("chat.timeline.interruption.userPause");
    expect(view.hasInterruption).toBe(true);
    expect(view.hasReadingSummary).toBe(false);
    expect(view.responseMessage?.id).toBe("partial");
    expect(view.firstProgress).toBe(-1);
  });

  it("keeps the final response outside the commentary group as a turn settles", () => {
    const items = [
      { id: "user", type: "userMessage" },
      { id: "note", type: "agentMessage", phase: "commentary", text: "Looking" },
      { id: "answer", type: "agentMessage", phase: "final_answer", text: "Found it" },
    ];
    for (const status of ["inProgress", "completed"]) {
      const view = turnPresentation({}, thread, { id: "turn", items, status }, false);
      expect(view.responseMessage?.id).toBe("answer");
      expect(
        view.groups.map(({ progress, entries }) => [progress, entries.map(({ item }) => item.id)]),
      ).toEqual([
        [false, ["user"]],
        [true, ["note"]],
        [false, ["answer"]],
      ]);
    }
  });

  it("only infers a completed phase-less reply when the same turn has no pending input", () => {
    const turn = {
      id: "turn",
      status: "completed",
      items: [{ id: "reply", type: "agentMessage", text: "Reply" }],
    };
    for (const [turnId, expectedSummary] of [
      ["turn", false],
      ["other", true],
    ] as const) {
      const project = {
        state: { interactions: { thread: { data: [{ turnId, status: "pending" }] } } },
      };
      const view = turnPresentation(project, thread, turn, false);
      expect(view.hasReadingSummary).toBe(expectedSummary);
      expect(view.responseMessage?.id).toBe("reply");
    }
  });

  it("keeps the summary and failure count when the final reply is on a missing page", () => {
    const turn = {
      id: "turn",
      status: "completed",
      items: [
        { id: "tool", type: "dynamicToolCall", historyOmitted: true, historyFailed: true },
        { id: "answer", type: "agentMessage", phase: "final_answer", historyOmitted: true },
        { id: "gap", type: "historyPageGap", tailGap: true },
      ],
    };
    const view = turnPresentation({}, thread, turn, false);
    expect(view.hasReadingSummary).toBe(true);
    expect(view.hasTailHistoryGap).toBe(true);
    expect(view.responseMessage).toBeUndefined();
    expect(view.omittedTurnFailures).toBe(1);
  });

  it("keeps mid-turn commentary inside a single progress group when an interrupted or completed turn has no final_answer", () => {
    const items = [
      { id: "user", type: "userMessage", content: [{ type: "text", text: "build book" }] },
      { id: "t1", type: "dynamicToolCall", tool: "fs_read", status: "completed", success: true },
      {
        id: "c1",
        type: "agentMessage",
        phase: "commentary",
        text: "Now I have the full picture. Let me set the plan and start executing.",
      },
      { id: "t2", type: "dynamicToolCall", tool: "edit_files", status: "completed", success: true },
      {
        id: "m-think",
        type: "agentMessage",
        phase: "commentary",
        text: "<think>still checking</think>",
      },
      {
        id: "t3",
        type: "dynamicToolCall",
        tool: "run_command",
        status: "completed",
        success: true,
      },
    ];
    for (const status of ["interrupted", "completed"] as const) {
      const view = turnPresentation({}, thread, { id: "turn", items, status }, false);
      const progressOnly = view.groups.filter((group) => group.progress);
      expect(progressOnly).toHaveLength(1);
      expect(progressOnly[0].entries.map(({ item }) => item.id)).toEqual([
        "execution:t1",
        "c1",
        "execution:t2",
      ]);
    }
  });

  it("still keeps a trailing partial reply outside TurnProgress when an interrupted turn ends on text", () => {
    const items = [
      { id: "user", type: "userMessage", content: [{ type: "text", text: "explain" }] },
      { id: "t1", type: "dynamicToolCall", tool: "fs_read", status: "completed", success: true },
      {
        id: "partial",
        type: "agentMessage",
        phase: "commentary",
        text: "Partial answer before stop",
      },
    ];
    const view = turnPresentation({}, thread, { id: "turn", items, status: "interrupted" }, false);
    expect(
      view.groups.map(({ progress, entries }) => [progress, entries.map(({ item }) => item.id)]),
    ).toEqual([
      [false, ["user"]],
      [true, ["execution:t1"]],
      [false, ["partial"]],
    ]);
  });
});

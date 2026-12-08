import { describe, expect, it } from "vite-plus/test";
import { turnPresentation } from "./turnPresentation.js";

const thread = { id: "thread" };

describe("turn presentation", () => {
  it("keeps the final response outside the commentary group as a turn settles", () => {
    const items = [
      { id: "user", type: "userMessage" },
      { id: "note", type: "agentMessage", phase: "commentary", text: "Looking" },
      { id: "answer", type: "agentMessage", phase: "final_answer", text: "Found it" },
    ];
    for (const status of ["inProgress", "completed"]) {
      const view = turnPresentation({}, thread, { id: "turn", items, status }, false, false);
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
      const view = turnPresentation(project, thread, turn, false, false);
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
    const view = turnPresentation({}, thread, turn, false, false);
    expect(view.hasReadingSummary).toBe(true);
    expect(view.hasTailHistoryGap).toBe(true);
    expect(view.responseMessage).toBeUndefined();
    expect(view.omittedTurnFailures).toBe(1);
  });
});

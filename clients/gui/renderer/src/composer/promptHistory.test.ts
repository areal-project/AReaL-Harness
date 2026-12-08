import { expect, it } from "vite-plus/test";
import { composerPromptHistory } from "./promptHistory.js";

const user = (id: string, text: string) => ({
  id,
  type: "userMessage",
  content: [{ type: "text", text }],
});

it("retains user prompts in order and excludes automatic continuation prompts", () => {
  expect(
    composerPromptHistory([
      {
        items: [
          {
            ...user("original", "first"),
            content: [
              { type: "text", text: "first" },
              { type: "image" },
              { type: "text", text: "second" },
            ],
          },
        ],
      },
      { continuedFromTurnId: "turn", items: [user("resume", "resume")] },
      {
        goal: { origin: "continuation", sequence: 2 },
        items: [
          { type: "agentMessage", id: "agent" },
          user("automatic", "continue goal"),
          user("manual", "new instruction"),
        ],
      },
      {},
    ]),
  ).toEqual(["first\nsecond", "new instruction"]);
});

import { describe, expect, it } from "vite-plus/test";
import { pendingMessageProjected, type PendingMessage } from "./pendingMessage.js";

function pending(overrides: Partial<PendingMessage> = {}): PendingMessage {
  return {
    text: "hello",
    files: [],
    previousUserIds: [],
    accepted: true,
    ...overrides,
  };
}

describe("pendingMessageProjected strict identity reconciliation", () => {
  it("never matches a turn with a mismatched requestId or commandId", () => {
    const turns = [
      {
        id: "t1",
        requestId: "req-other",
        items: [{ id: "u1", type: "userMessage" }],
      },
    ];
    expect(pendingMessageProjected(turns, pending({ commandId: "req-mine" }))).toBe(false);
    expect(pendingMessageProjected(turns, pending({ operationId: "req-mine" }))).toBe(false);
    expect(pendingMessageProjected(turns, pending({ commandId: "req-mine", turnId: "t1" }))).toBe(
      false,
    );
  });

  it("never matches an older user message already in previousUserIds", () => {
    const turns = [
      {
        id: "t1",
        items: [{ id: "u-old", type: "userMessage" }],
      },
    ];
    expect(
      pendingMessageProjected(
        turns,
        pending({ commandId: "req-steer", turnId: "t1", steer: true, previousUserIds: ["u-old"] }),
      ),
    ).toBe(false);
    expect(
      pendingMessageProjected(turns, pending({ turnId: "t1", previousUserIds: ["u-old"] })),
    ).toBe(false);
  });

  it("never matches steer preview against an unrelated new user item on the same turn", () => {
    const turns = [
      {
        id: "t1",
        requestId: "req-turn-1",
        items: [
          { id: "u-old", type: "userMessage" },
          { id: "u-unrelated-b", type: "userMessage", requestId: "req-other-b" },
          { id: "u-untagged-b", type: "userMessage" },
        ],
      },
    ];
    expect(
      pendingMessageProjected(
        turns,
        pending({
          commandId: "req-steer-a",
          turnId: "t1",
          steer: true,
          previousUserIds: ["u-old"],
        }),
      ),
    ).toBe(false);
    expect(
      pendingMessageProjected(
        turns,
        pending({
          operationId: "op-steer-a",
          turnId: "t1",
          steer: true,
          previousUserIds: ["u-old"],
        }),
      ),
    ).toBe(false);
  });

  it("matches only when exact commandId/turnId/messageId projects a new user message", () => {
    const turns = [
      {
        id: "t1",
        requestId: "req-1",
        items: [
          { id: "u-old", type: "userMessage" },
          { id: "u-new", type: "userMessage", commandId: "req-steer" },
        ],
      },
    ];
    expect(
      pendingMessageProjected(turns, pending({ commandId: "req-1", previousUserIds: ["u-old"] })),
    ).toBe(true);
    expect(
      pendingMessageProjected(
        turns,
        pending({ commandId: "req-steer", turnId: "t1", steer: true, previousUserIds: ["u-old"] }),
      ),
    ).toBe(true);
    expect(pendingMessageProjected(turns, pending({ messageId: "u-new" }))).toBe(true);
    expect(pendingMessageProjected(turns, pending({ messageId: "u-missing" }))).toBe(false);
  });
});

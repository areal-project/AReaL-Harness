import { describe, expect, it } from "vite-plus/test";
import {
  duplicatesPendingText,
  pendingMessageProjected,
  type PendingMessage,
} from "./pendingMessage.js";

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

  it("reconciles untagged steer items only by the message identity returned by Core", () => {
    const receipt = { commandId: "req-steer-a", turnId: "t1", messageId: "u-a" };
    const preview = pending({ ...receipt, steer: true, previousUserIds: ["u-old"] });
    const turn = {
      id: "t1",
      items: [
        { id: "u-old", type: "userMessage" },
        { id: "u-b", type: "userMessage" },
      ],
    };
    expect(pendingMessageProjected([turn], preview)).toBe(false);
    turn.items.push({ id: "u-a", type: "userMessage" });
    expect(pendingMessageProjected([turn], preview)).toBe(true);
    expect(pendingMessageProjected([turn], pending({ ...preview, messageId: "u-old" }))).toBe(
      false,
    );
    expect(pendingMessageProjected([{ ...turn, id: "other" }], preview)).toBe(false);
  });

  it("waits for the exact normal send identity when an untagged snapshot arrives first", () => {
    const turn = { id: "turn-1", items: [{ id: "user-1", type: "userMessage" }] };
    const preview = pending({ commandId: "req-local-1", accepted: false });
    expect(pendingMessageProjected([turn], preview)).toBe(false);
    const identical = {
      ...turn,
      items: [{ ...turn.items[0], content: [{ type: "text", text: preview.text }] }],
    };
    expect(duplicatesPendingText([identical], preview)).toBe(true);
    expect(pendingMessageProjected([identical], preview)).toBe(false);
    expect(duplicatesPendingText([identical], { ...preview, text: "different" })).toBe(false);
    expect(duplicatesPendingText([identical], { ...preview, accepted: true })).toBe(false);
    expect(
      pendingMessageProjected([turn], pending({ ...preview, accepted: true, turnId: "other" })),
    ).toBe(false);
    expect(
      pendingMessageProjected([turn], pending({ ...preview, accepted: true, turnId: "turn-1" })),
    ).toBe(true);
    expect(pendingMessageProjected([{ ...turn, requestId: "req-local-1" }], preview)).toBe(true);

    const conflictingItemTurn = [
      {
        id: "turn-2",
        items: [{ id: "user-2", type: "userMessage", requestId: "req-other" }],
      },
    ];
    expect(
      pendingMessageProjected(
        conflictingItemTurn,
        pending({ commandId: "req-local-2", accepted: false, previousUserIds: [] }),
      ),
    ).toBe(false);
  });
});

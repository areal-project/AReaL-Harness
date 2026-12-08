import { describe, expect, test } from "vite-plus/test";
import { applyConversationPatch, type JsonObject } from "../../packages/client/src/read-state.ts";

function makeSnapshot(text: string): JsonObject {
  return {
    thread: {
      id: "thread-1",
      turns: [
        {
          id: "turn-1",
          status: "inProgress",
          items: [
            {
              id: "item-1",
              type: "agentMessage",
              text,
              phase: "answer",
            },
          ],
        },
      ],
    },
  };
}

describe("applyConversationPatch conversationTextAppendV1", () => {
  test("appends incremental textAppend suffix while preserving existing item fields", () => {
    const initial = makeSnapshot("hello ");
    const next = applyConversationPatch(initial, {
      turns: [
        {
          id: "turn-1",
          items: [{ id: "item-1", textAppend: "world! 你好" }],
        },
      ],
    });

    const thread = next.thread as {
      turns: Array<{ items: Array<{ id: string; text: string; phase: string }> }>;
    };
    expect(thread.turns[0]?.items[0]).toEqual({
      id: "item-1",
      type: "agentMessage",
      text: "hello world! 你好",
      phase: "answer",
    });
  });

  test("falls back cleanly to full value replacement when item fields change", () => {
    const initial = makeSnapshot("draft");
    const next = applyConversationPatch(initial, {
      turns: [
        {
          id: "turn-1",
          items: [
            {
              id: "item-1",
              value: {
                id: "item-1",
                type: "agentMessage",
                text: "revised",
                phase: "final",
              },
            },
          ],
        },
      ],
    });

    const thread = next.thread as {
      turns: Array<{ items: Array<{ id: string; text: string; phase: string }> }>;
    };
    expect(thread.turns[0]?.items[0]?.text).toBe("revised");
    expect(thread.turns[0]?.items[0]?.phase).toBe("final");
  });

  test("rejects malformed patches with both value and textAppend, neither, or missing target", () => {
    const initial = makeSnapshot("hello");

    expect(() =>
      applyConversationPatch(initial, {
        turns: [
          {
            id: "turn-1",
            items: [
              {
                id: "item-1",
                value: { id: "item-1", text: "x" },
                textAppend: "y",
              },
            ],
          },
        ],
      }),
    ).toThrow(/Invalid item patch/);

    expect(() =>
      applyConversationPatch(initial, {
        turns: [
          {
            id: "turn-1",
            items: [{ id: "item-1" }],
          },
        ],
      }),
    ).toThrow(/Invalid item patch/);

    expect(() =>
      applyConversationPatch(initial, {
        turns: [
          {
            id: "turn-1",
            items: [{ id: "missing-item", textAppend: "delta" }],
          },
        ],
      }),
    ).toThrow(/Missing item for textAppend patch/);
  });
});

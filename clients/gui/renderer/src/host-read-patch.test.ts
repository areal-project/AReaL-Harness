import { describe, expect, test } from "vite-plus/test";
import {
  applyConversationPatch,
  threadStructuralRevision,
  type JsonObject,
} from "../../packages/client/src/read-state.ts";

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

describe("threadStructuralRevision (PR-S2 Round 3 B2)", () => {
  test("preserves revision across textAppend and text-only value patches, and bumps on non-tail tool completion or structural changes", () => {
    const initial: JsonObject = {
      thread: {
        id: "thread-b2",
        turns: [
          {
            id: "turn-1",
            status: "inProgress",
            items: [
              { id: "tool-a", type: "dynamicToolCall", tool: "shell", status: "inProgress" },
              { id: "tool-b", type: "dynamicToolCall", tool: "read_file", status: "completed" },
              { id: "msg-1", type: "agentMessage", text: "Hello", status: "inProgress" },
              { id: "reason-1", type: "reasoning", text: "Thinking", status: "inProgress" },
            ],
          },
        ],
      },
    };
    const rev0 = threadStructuralRevision(initial.thread as JsonObject);
    expect(rev0).toBeGreaterThan(0);

    // 1. textAppend on agentMessage keeps exact same revision.
    const afterAppend = applyConversationPatch(initial, {
      turns: [{ id: "turn-1", items: [{ id: "msg-1", textAppend: " world" }] }],
    });
    expect(threadStructuralRevision(afterAppend.thread as JsonObject)).toBe(rev0);

    // 2. Proven text-only value replacement on reasoning keeps exact same revision.
    const afterReasoningValue = applyConversationPatch(afterAppend, {
      turns: [
        {
          id: "turn-1",
          items: [
            {
              id: "reason-1",
              value: {
                id: "reason-1",
                type: "reasoning",
                text: "Thinking deeper",
                status: "inProgress",
              },
            },
          ],
        },
      ],
    });
    expect(threadStructuralRevision(afterReasoningValue.thread as JsonObject)).toBe(rev0);

    // 3. Non-tail tool A completion MUST increment revision!
    const afterNonTailComplete = applyConversationPatch(afterReasoningValue, {
      turns: [
        {
          id: "turn-1",
          items: [
            {
              id: "tool-a",
              value: {
                id: "tool-a",
                type: "dynamicToolCall",
                tool: "shell",
                status: "completed",
                success: true,
              },
            },
          ],
        },
      ],
    });
    const rev1 = threadStructuralRevision(afterNonTailComplete.thread as JsonObject);
    expect(rev1).toBeGreaterThan(rev0);

    // 4. Status change on agentMessage increments revision.
    const afterStatusChange = applyConversationPatch(afterNonTailComplete, {
      turns: [
        {
          id: "turn-1",
          items: [
            {
              id: "msg-1",
              value: {
                id: "msg-1",
                type: "agentMessage",
                text: "Hello world",
                status: "completed",
              },
            },
          ],
        },
      ],
    });
    const rev2 = threadStructuralRevision(afterStatusChange.thread as JsonObject);
    expect(rev2).toBeGreaterThan(rev1);

    // 5. Full fresh observation assigns a brand new revision.
    const freshObservation: JsonObject = {
      id: "thread-b2",
      turns: [],
    };
    expect(threadStructuralRevision(freshObservation)).toBeGreaterThan(rev2);
  });
});

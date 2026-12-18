import { describe, expect, it } from "vite-plus/test";
import {
  deferredFindItems,
  findTurnIdForItemId,
  indexThreadFindMatches,
  MAX_FIND_MATCHES,
  projectMarkdownToPlainText,
} from "./threadFindIndex.js";

describe("threadFindIndex", () => {
  it("projects Markdown links, emphasis, code, and inline thinking cleanly without false matches", () => {
    const projected = projectMarkdownToPlainText(
      "## Heading\nSee [clickable target](https://hidden.example.com/secret) with **bold** and `inline_code`.",
    );
    expect(projected).toContain("Heading");
    expect(projected).toContain("clickable target");
    expect(projected).not.toContain("https://hidden.example.com/secret");
    expect(projected).toContain("bold");
    expect(projected).toContain("inline_code");

    const turns = [
      {
        id: "t1",
        status: "completed",
        items: [
          {
            id: "u1",
            type: "userMessage",
            content: [{ type: "text", text: "Please inspect **clickable target**." }],
          },
          {
            id: "a1",
            type: "agentMessage",
            phase: "final_answer",
            text: "<think>hidden internal reasoning</think>Visible [clickable target](https://example.com) and clickable target again.",
          },
        ],
      },
    ];

    const hiddenSearch = indexThreadFindMatches(turns, "hidden internal reasoning");
    expect(hiddenSearch.matches).toHaveLength(0);
    expect(hiddenSearch.capped).toBe(false);
    expect(hiddenSearch.scope).toBe("resident");

    const urlSearch = indexThreadFindMatches(turns, "example.com");
    expect(urlSearch.matches).toHaveLength(0);

    const repeated = indexThreadFindMatches(turns, "clickable target");
    expect(repeated.matches).toHaveLength(3);
    expect(repeated.matches.map((m) => [m.turnId, m.itemId, m.occurrenceIndex])).toEqual([
      ["t1", "u1", 0],
      ["t1", "a1", 0],
      ["t1", "a1", 1],
    ]);
    expect(repeated.matches[1]!.startOffset).toBeLessThan(repeated.matches[2]!.startOffset);
    expect(repeated.matches[1]!.matchedText).toBe("clickable target");
  });

  it("indexes questionAnswer ([data-question-answer]) and collapsed dynamicToolCall groups with ancestor metadata", () => {
    const turns = [
      {
        id: "t-qa",
        status: "completed",
        items: [
          {
            id: "tool-1",
            type: "dynamicToolCall",
            tool: "fs_read",
            arguments: { path: "src/needle-file.ts" },
            status: "completed",
            success: true,
            contentItems: [{ type: "inputText", text: "needle inside tool output" }],
          },
          {
            id: "ask-1",
            type: "dynamicToolCall",
            tool: "ask_user_question",
            arguments: {
              questions: [{ id: "q1", title: "Pick needle strategy" }],
            },
            status: "completed",
            success: true,
            contentItems: [
              {
                type: "inputText",
                text: JSON.stringify({ answers: { q1: "Use needle Option A" } }),
              },
            ],
          },
          {
            id: "ans-1",
            type: "agentMessage",
            phase: "final_answer",
            text: "Done with needle.",
          },
        ],
      },
    ];

    const result = indexThreadFindMatches(turns, "needle");
    const qaMatches = result.matches.filter((m) => m.targetKind === "question-answer");
    expect(qaMatches.length).toBeGreaterThanOrEqual(2);
    expect(qaMatches[0]!.itemId).toBe("question-answer:ask-1");
    expect(qaMatches[0]!.occurrenceIndex).toBe(0);
    expect(qaMatches[1]!.occurrenceIndex).toBe(1);

    const toolMatches = result.matches.filter((m) => m.itemId === "tool-1");
    expect(toolMatches.length).toBeGreaterThanOrEqual(2);
    expect(toolMatches[0]!.collapsedAncestorIds?.length).toBeGreaterThan(0);
    expect(toolMatches[0]!.collapsedAncestorIds).toContain("tool-1");

    const finalMatches = result.matches.filter((m) => m.itemId === "ans-1");
    expect(finalMatches).toHaveLength(1);
    expect(finalMatches[0]!.collapsedAncestorIds).toBeUndefined();
  });

  it("indexes literal patch bodies in collapsed file tools without rendering Markdown", () => {
    const item = {
      id: "edit",
      type: "dynamicToolCall",
      tool: "edit_files",
      status: "completed",
      arguments: {
        files: [
          { path: "notes.md", patches: [{ oldText: "old", newText: "**visible** visible" }] },
        ],
      },
    };
    const turns = [{ id: "turn", status: "completed", items: [item] }];
    expect(
      indexThreadFindMatches(turns, "visible").matches.map((m) => [m.itemId, m.occurrenceIndex]),
    ).toEqual([
      ["edit", 0],
      ["edit", 1],
    ]);
    expect(indexThreadFindMatches(turns, "**visible**").matches[0]?.collapsedAncestorIds).toContain(
      "edit",
    );
  });

  it("only admits small resident tool previews within the find budget, newest first", () => {
    const preview = {
      id: "tool",
      type: "historyDeferred",
      originalType: "dynamicToolCall",
      totalBytes: 70000,
    };
    const items = [
      { ...preview, id: "old" },
      { ...preview, id: "huge", totalBytes: 200000 },
      preview,
      { ...preview, id: "omitted", historyOmitted: true },
      { ...preview, id: "message", originalType: "agentMessage" },
    ];
    expect(deferredFindItems([{ items }])).toEqual(["tool"]);
    expect(items[0].id).toBe("old");
  });

  it("caps matches at MAX_FIND_MATCHES (2000) and marks capped=true with resident scope", () => {
    const repeatedLine = Array.from({ length: 2050 }, () => "alpha").join(" ");
    const turns = [
      {
        id: "t-cap",
        status: "completed",
        items: [
          {
            id: "a-cap",
            type: "agentMessage",
            phase: "final_answer",
            text: repeatedLine,
          },
        ],
      },
    ];

    const result = indexThreadFindMatches(turns, "alpha");
    expect(result.matches).toHaveLength(MAX_FIND_MATCHES);
    expect(result.capped).toBe(true);
    expect(result.scope).toBe("resident");
    expect(result.matches[0]!.occurrenceIndex).toBe(0);
    expect(result.matches[MAX_FIND_MATCHES - 1]!.occurrenceIndex).toBe(MAX_FIND_MATCHES - 1);
  });

  it("resolves turnId for direct item IDs, callIds, processRecords, and question-answer IDs", () => {
    const turns = [
      {
        id: "turn-a",
        status: "completed",
        items: [
          {
            id: "tool-a",
            callId: "call-a",
            type: "dynamicToolCall",
            processRecords: [{ id: "rec-a", callId: "rec-call-a" }],
          },
        ],
      },
      {
        id: "turn-b",
        status: "completed",
        items: [{ id: "ask-b", type: "dynamicToolCall", tool: "ask_user_question" }],
      },
    ];

    expect(findTurnIdForItemId(turns, "tool-a")).toBe("turn-a");
    expect(findTurnIdForItemId(turns, "call-a")).toBe("turn-a");
    expect(findTurnIdForItemId(turns, "rec-a")).toBe("turn-a");
    expect(findTurnIdForItemId(turns, "question-answer:ask-b")).toBe("turn-b");
    expect(findTurnIdForItemId(turns, "missing-id")).toBeUndefined();
  });
});

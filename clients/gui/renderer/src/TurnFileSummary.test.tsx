import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { TurnFileSummary } from "./TurnFileSummary.js";
import { TurnTranscriptProvider } from "./messages/turnTranscriptContext.js";
import { TurnUiStateStore } from "./messages/turnUiStateStore.js";
import { turnResourceCache } from "./messages/turnResourceCache.js";
import type { Data } from "./services.js";

vi.mock("./i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id }),
}));

function makeWriteItem(index: number): Data {
  return {
    id: `w-${index}`,
    type: "dynamicToolCall",
    tool: "fs_write",
    status: "completed",
    success: true,
    contentItems: [
      {
        type: "inputText",
        text: JSON.stringify({
          path: `workspace://repo/src/file-${index}.ts`,
          sha256: "a".repeat(64),
          size: 100 + index,
        }),
      },
    ],
  };
}

function makeCompletedTurn(turnId: string, fileCount: number): Data {
  return {
    id: turnId,
    status: "completed",
    items: Array.from({ length: fileCount }, (_, idx) => makeWriteItem(idx)),
  };
}

afterEach(() => {
  turnResourceCache.clear();
});

describe("TurnFileSummary unmount-safe persistence & review cache", () => {
  it("restores persisted expanded=true on remount without resetting and isolates other turns", () => {
    const store = new TurnUiStateStore();
    const ownerKey = JSON.stringify(["proj-1", "thread-1", false]);
    const turnA = makeCompletedTurn("turn-a", 7);
    const turnB = makeCompletedTurn("turn-b", 7);
    const readTurnReview = vi.fn(async () => ({ turnId: "turn-a", files: [] }));

    // Simulate user having expanded turn-a before virtualizer unmounted it.
    store.setEntry("main", ownerKey, "turn-file-summary:turn-a:expanded", true);

    const remountedA = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", ownerKey, connectionId: "conn-1", uiStateStore: store } },
        createElement(TurnFileSummary, {
          turn: turnA,
          readTurnReview,
          onFile: vi.fn(),
          onReview: vi.fn(),
        }),
      ),
    );
    expect(remountedA).toContain('data-expanded="true"');
    expect(remountedA).toContain("src/file-6.ts");
    expect(remountedA).toContain("收起文件");

    // Different turn starts collapsed without clobbering turn-a's persisted state.
    const mountedB = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", ownerKey, connectionId: "conn-1", uiStateStore: store } },
        createElement(TurnFileSummary, {
          turn: turnB,
          readTurnReview,
          onFile: vi.fn(),
          onReview: vi.fn(),
        }),
      ),
    );
    expect(mountedB).toContain('data-expanded="false"');
    expect(mountedB).not.toContain("src/file-6.ts");
    expect(store.getEntry("main", ownerKey, "turn-file-summary:turn-a:expanded")).toBe(true);
  });

  it("hydrates cached turn review totals synchronously on remount with 0 redundant RPCs", () => {
    const store = new TurnUiStateStore();
    const ownerKey = JSON.stringify(["proj-1", "thread-1", false]);
    const turn = makeCompletedTurn("turn-cached", 2);
    const identity = JSON.stringify([
      "turn-cached",
      "completed",
      [
        { path: "src/file-0.ts", size: 100 },
        { path: "src/file-1.ts", size: 101 },
      ],
    ]);

    turnResourceCache.set(
      {
        connectionId: "conn-1",
        sourceThreadId: ownerKey,
        resourceKind: "turn-review",
        generation: "gen-1",
        turnId: "turn-cached",
        itemId: "",
        identitySig: identity,
      },
      {
        totals: new Map([
          ["src/file-0.ts", { additions: 12, deletions: 3 }],
          ["src/file-1.ts", { additions: 5, deletions: 1 }],
        ]),
        unavailable: new Map(),
      },
    );

    const readTurnReview = vi.fn(async () => ({ turnId: "turn-cached", files: [] }));
    const html = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        {
          value: {
            viewId: "main",
            ownerKey,
            connectionId: "conn-1",
            generation: "gen-1",
            uiStateStore: store,
          },
        },
        createElement(TurnFileSummary, {
          turn,
          readTurnReview,
          onFile: vi.fn(),
          onReview: vi.fn(),
        }),
      ),
    );

    expect(html).toContain("+17");
    expect(html).toContain("-4");
    expect(html).not.toContain("统计中");
    expect(readTurnReview).not.toHaveBeenCalled();
  });
});

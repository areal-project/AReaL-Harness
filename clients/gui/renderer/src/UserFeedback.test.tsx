import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { UserFeedback } from "./UserFeedback.js";
import { TurnTranscriptProvider } from "./messages/turnTranscriptContext.js";
import {
  MAX_ENTRIES_PER_OWNER,
  MAX_OWNERS,
  TurnUiStateStore,
} from "./messages/turnUiStateStore.js";
import { turnResourceCache } from "./messages/turnResourceCache.js";
import type { Action, Data } from "./services.js";

vi.hoisted(() => {
  vi.stubGlobal("document", { body: {} });
});

vi.mock("./i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id }),
}));
vi.mock("./user-feedback-status.js", () => ({
  useFeedbackAvailability: () => ({
    supported: true,
    enabled: true,
    connected: true,
    opted_in: true,
  }),
}));
vi.mock("./components/ai-elements/message.js", () => ({
  MessageResponse: ({ children }: { children: string }) => createElement("div", null, children),
}));
vi.mock("react-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-dom")>();
  return {
    ...actual,
    createPortal: (node: unknown) => node,
  };
});

const project: Data = {
  id: "proj-1",
  core: { connectionGeneration: "gen-1", features: { sidePreview: true } },
  state: { connected: true, threads: {} },
  desktopCapabilities: { currentCommands: true },
};
const thread: Data = { id: "thread-1", conversation: { kind: "main" } };
const turn: Data = { id: "turn-7", status: "completed" };
const item: Data = { id: "msg-7", type: "agentMessage", text: "Answer" };

afterEach(() => {
  turnResourceCache.clear();
});

describe("UserFeedback draft leases and resource cache", () => {
  it("hydrates dirty feedback draft from lease-protected store even after LRU eviction floods", () => {
    const store = new TurnUiStateStore();
    const ownerKey = JSON.stringify([project.id, thread.id]);
    const draftKey = `user-feedback:${project.id}:${thread.id}:${turn.id}:${item.id}`;

    store.setDraft("main", ownerKey, draftKey, {
      draft: { id: "fb-1", rating: "down", state: "draft" },
      rating: "down",
      reason: "Unsaved user critique preserved across virtual unmount",
      analysis: "",
      followup: "",
      lastAnswer: "",
      open: true,
      dirty: true,
    });

    // Flood UI state entries and owners to verify draft lease is completely immune to LRU eviction.
    for (let i = 0; i < MAX_ENTRIES_PER_OWNER + 50; i += 1) {
      store.setEntry("main", ownerKey, `noise-${i}`, i);
    }
    for (let i = 0; i < MAX_OWNERS + 4; i += 1) {
      store.setEntry("main", `other-owner-${i}`, "k", true);
    }
    expect(store.hasDraft("main", ownerKey, draftKey)).toBe(true);

    const action = vi.fn() as unknown as Action;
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
        createElement(UserFeedback, {
          project,
          thread,
          turn,
          item,
          action,
          dark: false,
        }),
      ),
    );

    expect(html).toContain('data-open="true"');
    expect(html).toContain("Unsaved user critique preserved across virtual unmount");
    expect(html).toContain("哪里需要改进？");
    expect(action).not.toHaveBeenCalled();

    // Disposing owner cleanly releases the protected draft lease.
    store.disposeOwner("main", ownerKey);
    expect(store.hasDraft("main", ownerKey, draftKey)).toBe(false);
  });

  it("preserves submissionUnknown retry state across closed portal remount", () => {
    const store = new TurnUiStateStore();
    const ownerKey = JSON.stringify([project.id, thread.id]);
    const draftKey = `user-feedback:${project.id}:${thread.id}:${turn.id}:${item.id}`;

    store.setDraft("main", ownerKey, draftKey, {
      draft: { id: "fb-unknown", rating: "up", state: "draft", submissionUnknown: true },
      rating: "up",
      reason: "Great explanation",
      analysis: "",
      followup: "",
      lastAnswer: "",
      open: true,
      dirty: true,
    });

    const html = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", ownerKey, uiStateStore: store } },
        createElement(UserFeedback, {
          project,
          thread,
          turn,
          item,
          action: vi.fn() as unknown as Action,
          dark: false,
        }),
      ),
    );
    expect(html).toContain("重试原评价");
    expect(html).toContain("Great explanation");
  });
});

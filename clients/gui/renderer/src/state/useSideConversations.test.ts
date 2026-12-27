import { expect, it, vi } from "vite-plus/test";
import { useSideConversations } from "./useSideConversations.js";

const mocks = vi.hoisted(() => ({ add: vi.fn(), reveal: vi.fn(), synthetic: false }));
vi.mock("react", () => ({ useRef: (value: unknown) => ({ current: value }) }));
vi.mock("../ComposerSubmission.js", () => ({ captureMessageContext: vi.fn() }));
vi.mock("../Composer.js", () => ({ sending: new Set() }));
vi.mock("../i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: (id: string) => id }) }));
vi.mock("../conversationSelectionReference.js", () => ({
  addConversationSelection: mocks.add,
  conversationSelectionScope: () => "child-scope",
  selectionLimitMessage: () => "limit",
}));
vi.mock("../useSideChatTabs.js", () => {
  const tab = {
    status: "live",
    id: "side:child",
    projectId: "project",
    parentId: "parent",
    childId: "child",
  };
  return {
    useSideChatTabs: () => ({
      tabs: [
        mocks.synthetic
          ? { ...tab, status: "creating", id: "side:pending:a", childId: "pending:a" }
          : tab,
      ],
      getTab: () => tab,
      hasChild: () => true,
    }),
  };
});

it.each([
  ["pending placeholder", "generation", false],
  ["same generation", "generation", true],
  ["replaced generation", "replacement", false],
  ["missing generation", undefined, false],
])(
  "attaches a selection only to the %s after public read",
  async (_label, generation, accepted) => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    mocks.synthetic = _label === "pending placeholder";
    mocks.add.mockReset().mockReturnValue({ ok: true });
    mocks.reveal.mockReset();
    const project = {
      id: "project",
      core: {
        instanceId: "generation",
        serviceGeneration: "generation",
        features: { sideExecutableV2: true },
      },
      state: { connected: true },
      pending: [],
    };
    const thread = { id: "parent" };
    const action = vi.fn(async () => ({
      projects: [
        {
          id: "project",
          core: {
            instanceId: generation === undefined ? "generation" : "service-id",
            serviceGeneration: generation,
          },
          state: { threads: { child: { conversation: { origin: { sourceThreadId: "parent" } } } } },
        },
      ],
    }));
    const panels = {
      view: { panel: mocks.synthetic ? "side:pending:a" : "side:child", workspaceView: "side" },
      revealSide: mocks.reveal,
    };
    const state = useSideConversations(
      project,
      thread,
      "parent",
      { projects: [], connection: { state: "ready" } } as never,
      action as never,
      panels as never,
      false,
      false,
      () => {},
      () => {},
    );
    state.openSideSelection({}, "quote", undefined, {
      id: "ref",
      sourceSessionId: "parent",
      sourceRowId: "row",
      contentType: "text",
      text: "quote",
    } as never);
    if (mocks.synthetic) expect(action).not.toHaveBeenCalled();
    else await vi.waitFor(() => expect(action).toHaveBeenCalled());
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(mocks.add).toHaveBeenCalledTimes(accepted ? 1 : 0);
    expect(mocks.reveal).toHaveBeenCalledTimes(accepted ? 1 : 0);
  },
);

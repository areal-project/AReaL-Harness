import { expect, it, vi } from "vite-plus/test";
import { useSideConversations } from "./useSideConversations.js";

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  reveal: vi.fn(),
  replaceSideTab: vi.fn(),
  createImpl: undefined as
    | ((
        projectId: string,
        sourceThreadId: string,
        firstText?: string,
        options?: {
          onPending?: (tab: {
            id: string;
            projectId: string;
            parentId: string;
            childId: string;
          }) => void;
        },
      ) => Promise<unknown>)
    | undefined,
  onTabPromoted: undefined as
    | ((
        previous: { id: string; projectId: string; parentId: string; childId: string },
        promoted: { id: string; projectId: string; parentId: string; childId: string },
      ) => void)
    | undefined,
}));
vi.mock("react", () => ({ useRef: (value: unknown) => ({ current: value }) }));
vi.mock("../Composer.js", () => ({ sending: new Set() }));
vi.mock("../composerDraftStorage.js", () => ({
  composerDraftStorage: { getItem: () => null, setItem() {} },
}));
vi.mock("../i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: (id: string) => id }) }));
vi.mock("../conversationSelectionReference.js", () => ({
  addConversationSelection: mocks.add,
  conversationSelectionScope: () => "child-scope",
  selectionLimitMessage: () => "limit",
}));
vi.mock("../useSideChatTabs.js", () => {
  const tab = { id: "side:child", projectId: "project", parentId: "parent", childId: "child" };
  return {
    isPendingSideChildId: (childId: string) => childId.startsWith("pending:"),
    useSideChatTabs: (
      _action: unknown,
      _projects: unknown,
      _connectionId: unknown,
      callbacks?: {
        onTabPromoted?: (
          previous: { id: string; projectId: string; parentId: string; childId: string },
          promoted: { id: string; projectId: string; parentId: string; childId: string },
        ) => void;
      },
    ) => {
      mocks.onTabPromoted = callbacks?.onTabPromoted;
      return {
        tabs: [tab],
        getTab: () => tab,
        hasChild: () => true,
        create: (...args: Parameters<NonNullable<typeof mocks.createImpl>>) =>
          mocks.createImpl ? mocks.createImpl(...args) : Promise.resolve(tab),
        retryCreation: vi.fn(),
        recoverCreation: vi.fn(),
        close: vi.fn(async () => {}),
        forget: vi.fn(),
        settleCreation: vi.fn(),
        pendingCreation: () => undefined,
        creationError: () => undefined,
      };
    },
  };
});

it.each([
  ["same generation", "generation", true],
  ["replaced generation", "replacement", false],
  ["missing generation", undefined, false],
])(
  "attaches a selection only to the %s after public read",
  async (_label, generation, accepted) => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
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
      view: { panel: "side:child", workspaceView: "side" },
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
    await vi.waitFor(() => expect(action).toHaveBeenCalled());
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(mocks.add).toHaveBeenCalledTimes(accepted ? 1 : 0);
    expect(mocks.reveal).toHaveBeenCalledTimes(accepted ? 1 : 0);
  },
);

it("reveals the optimistic pending tab before side.create resolves and forwards promotion via replaceSideTab", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  mocks.reveal.mockReset();
  mocks.replaceSideTab.mockReset();
  let resolveCreate!: (value: unknown) => void;
  const pendingTab = {
    id: "side:pending:slot-1",
    projectId: "project",
    parentId: "parent",
    childId: "pending:slot-1",
  };
  const liveTab = {
    id: "side:child-live",
    projectId: "project",
    parentId: "parent",
    childId: "child-live",
  };
  mocks.createImpl = (_projectId, _sourceThreadId, _firstText, options) => {
    options?.onPending?.(pendingTab);
    return new Promise((resolve) => {
      resolveCreate = resolve;
    });
  };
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
  const panels = {
    view: { panel: "", workspaceView: "split" },
    revealSide: mocks.reveal,
    replaceSideTab: mocks.replaceSideTab,
  };
  const state = useSideConversations(
    project,
    { id: "parent" },
    "parent",
    { projects: [], connection: { state: "ready" } } as never,
    vi.fn() as never,
    panels as never,
    false,
    false,
    () => {},
    () => {},
  );

  const pendingPromise = state.createSide("Explain now");
  // Frame 1: revealSide fires synchronously before side.create resolves.
  expect(mocks.reveal).toHaveBeenCalledTimes(1);
  expect(mocks.reveal).toHaveBeenCalledWith(pendingTab, false);

  mocks.onTabPromoted?.(pendingTab, liveTab);
  resolveCreate(liveTab);
  await pendingPromise;
  expect(mocks.replaceSideTab).toHaveBeenCalledWith(pendingTab, liveTab);
  // Promotion swaps in place without redundantly re-revealing.
  expect(mocks.reveal).toHaveBeenCalledTimes(1);
  mocks.createImpl = undefined;
});

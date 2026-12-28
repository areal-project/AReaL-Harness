import { createElement, type SetStateAction } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { PlatformServices, Snapshot } from "../services.js";
import { useSessionNavigation } from "./useSessionNavigation.js";

const seed = vi.hoisted(() => ({
  snapshot: undefined as Snapshot | undefined,
  selectedProject: undefined as string | undefined,
  stateIndex: 0,
  restoration: undefined as ReturnType<typeof useSessionNavigation>["restoration"],
  hostGeneration: undefined as string | undefined,
  connectionId: undefined as string | undefined,
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) => {
      const selected = seed.stateIndex++ === 2 && seed.selectedProject;
      const [value, setValue] = react.useState(
        selected ||
          (seed.snapshot && initial && typeof initial === "object" && "projects" in initial
            ? seed.snapshot
            : initial),
      );
      return seed.stateIndex === 2
        ? [
            value,
            (next: SetStateAction<typeof seed.restoration>) => {
              seed.restoration = typeof next === "function" ? next(seed.restoration) : next;
              setValue(next);
            },
          ]
        : [value, setValue];
    },
  };
});
afterEach(() => {
  seed.snapshot = undefined;
  seed.selectedProject = undefined;
  seed.restoration = undefined;
  seed.hostGeneration = undefined;
  seed.connectionId = undefined;
  vi.unstubAllGlobals();
});

function fixture(
  native: boolean,
  connect: (resume: boolean) => Promise<void>,
  recoveryOnly = false,
  persistedHistory = false,
  selectedThreadId = owner.threadId,
) {
  seed.snapshot ??= {
    connection: { state: "ready" },
    projects: [{ id: owner.projectId, root: "/fixture", state: { connected: false, threads: {} } }],
  };
  vi.stubGlobal("localStorage", {
    getItem: (key: string) =>
      key === "areal-gui:project"
        ? owner.projectId
        : key === `areal-gui:thread:${owner.projectId}`
          ? selectedThreadId
          : null,
    setItem: () => {},
  });
  const events: string[] = [];
  const command = vi.fn(async (name: string, params: Record<string, unknown>) => {
    events.push(name);
    if (name === "connectService") return { value: null };
    if (name === "connect") await connect(params.resumeScheduling === true);
    return {
      value: {
        projects: [],
        library: {
          projects: {},
          threads: {},
          projectOrder: [],
          sidebarThreadOrder: [],
          sidebarRevision: 0,
          settings: {},
          sections: [],
        },
        connection: { state: "ready" },
      },
    };
  });
  const selectSession = vi.fn(
    async (_target: { projectId: string; threadId: string; persisted?: boolean } | null) => {
      events.push("read");
    },
  );
  const services = {
    capabilities: { native, mutations: true },
    workbench: { call: command },
    reads: {
      selectSession,
      status: () => ({
        connection: "ready",
        identity: {
          persistedHistory,
          hostId: "host",
          hostGeneration: seed.hostGeneration,
          connectionId: seed.connectionId,
        },
      }),
    },
  } as unknown as PlatformServices;
  const recoverPersistedHistory = vi.fn(
    async (_target: { projectId: string; threadId: string } | null) => {},
  );
  if (recoveryOnly) {
    services.reads = undefined;
    services.recoverPersistedHistory = recoverPersistedHistory;
  }
  let navigation: ReturnType<typeof useSessionNavigation> | undefined;
  function Harness() {
    navigation = useSessionNavigation(services, vi.fn());
    return null;
  }
  seed.stateIndex = 0;
  renderToStaticMarkup(createElement(Harness));
  if (!navigation) throw Error("Navigation not mounted");
  return { navigation, command, selectSession, recoverPersistedHistory, events, services };
}
const owner = { projectId: "saved-project", threadId: "old-thread", connectionGeneration: 0 };

it("opens a fresh draft in a stopped project without an empty Thread target", async () => {
  const connect = vi.fn(async () => {});
  const f = fixture(true, connect, false, true);
  await f.navigation.selectConversation(owner.projectId, "");
  expect(f.command).toHaveBeenCalledExactlyOnceWith("connect", { projectId: owner.projectId });
  expect(connect).toHaveBeenCalledTimes(1);
  expect(f.selectSession).toHaveBeenCalledExactlyOnceWith(null);
});

it("browser reads stopped project history without activating execution", async () => {
  const f = fixture(
    false,
    async () => {
      throw Error("reading history must not activate Core");
    },
    false,
    true,
  );
  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(f.events).toEqual(["read"]);
  expect(f.selectSession).toHaveBeenCalledExactlyOnceWith({
    projectId: owner.projectId,
    threadId: owner.threadId,
    persisted: true,
  });
});

it("does not reopen a persisted reader while its execution changes generation", async () => {
  seed.selectedProject = owner.projectId;
  seed.snapshot = {
    connection: { state: "ready" },
    projects: [
      {
        id: owner.projectId,
        root: "/fixture",
        core: { connectionGeneration: "starting-generation" },
        state: {
          connected: false,
          threads: { [owner.threadId]: { id: owner.threadId, persistedHistory: true } },
        },
      },
    ],
  };
  const f = fixture(true, async () => {}, false, true);
  await f.navigation.restoreConversation(owner, "connect");
  f.navigation.synchronizeRestoration();
  await Promise.resolve();
  expect(f.selectSession).toHaveBeenCalledTimes(1);
  expect(f.command).not.toHaveBeenCalled();
});

it("uses the live reader when persisted history is locked", async () => {
  const f = fixture(true, async () => {}, false, true);
  f.selectSession.mockRejectedValueOnce(
    Object.assign(Error("history locked"), { code: "PERSISTED_HISTORY_UNAVAILABLE" }),
  );
  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(f.events.filter((event) => event !== "library")).toEqual(["connect", "read"]);
  expect(f.selectSession).toHaveBeenLastCalledWith({
    projectId: owner.projectId,
    threadId: owner.threadId,
  });
});

it("refreshes the Host directory after cold activation before opening an empty conversation", async () => {
  const f = fixture(true, async () => {}, false, true);
  let directoryReady = false;
  const refreshProjects = vi.fn(async () => {
    f.events.push("refresh");
    directoryReady = true;
  });
  Object.assign(f.services.reads!, { refreshProjects });
  f.selectSession.mockImplementation(async (target) => {
    f.events.push(target?.persisted ? "persisted" : "live");
    if (target?.persisted)
      throw Object.assign(new Error("No saved messages"), {
        code: "PERSISTED_HISTORY_UNAVAILABLE",
      });
    if (!directoryReady) throw new Error("Project Core unavailable");
  });

  await f.navigation.selectConversation(owner.projectId, owner.threadId);

  expect(f.events.filter((event) => event !== "library")).toEqual([
    "persisted",
    "connect",
    "refresh",
    "live",
  ]);
  expect(seed.restoration).toMatchObject({ pending: false, error: "" });
});

it("keeps persisted history read-only when execution activation is unavailable", async () => {
  const f = fixture(
    false,
    async () => {
      throw Error("unexpected activation");
    },
    false,
    true,
  );
  f.services.capabilities!.mutations = false;
  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(f.command).not.toHaveBeenCalled();
  expect(f.selectSession).toHaveBeenCalledExactlyOnceWith({
    projectId: owner.projectId,
    threadId: owner.threadId,
    persisted: true,
  });
});

it("does not reopen an old conversation after its delayed connection completes", async () => {
  let release!: () => void;
  const connected = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(true, () => connected);
  const first = f.navigation.selectConversation(owner.projectId, owner.threadId);
  await vi.waitFor(() => expect(f.events).toEqual(["connect"]));
  const second = f.navigation.selectConversation(owner.projectId, "new-thread");
  try {
    await vi.waitFor(() => expect(f.events).toEqual(["connect", "connect"]));
  } finally {
    release();
    await Promise.all([first, second]);
  }
  expect(f.selectSession).not.toHaveBeenCalledWith({
    projectId: owner.projectId,
    threadId: owner.threadId,
  });
  expect(f.selectSession).toHaveBeenLastCalledWith({
    projectId: owner.projectId,
    threadId: "new-thread",
  });
});

it("connects a stopped execution when its logical project is already connected", async () => {
  seed.snapshot = {
    connection: { state: "ready" },
    projects: [
      {
        id: owner.projectId,
        root: "/main",
        core: { connectionGeneration: "main-generation" },
        state: { connected: true, threads: {} },
        summaries: [
          {
            id: owner.threadId,
            executionRoot: "/worktree",
            executionConnected: false,
            executionCore: { connectionGeneration: "worktree-generation" },
          },
        ],
      },
    ],
  };
  const f = fixture(true, async () => {});
  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(f.events.filter((event) => event !== "library")).toEqual(["connect", "read"]);
});

it.each([true, false])(
  "connects a stopped saved project before Host history on native=%s",
  async (native) => {
    let release!: () => void;
    const connected = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = fixture(native, () => connected);
    const opening = f.navigation.restoreConversation(owner, "connect");
    try {
      await vi.waitFor(() =>
        expect(f.command).toHaveBeenCalledWith("connect", {
          projectId: owner.projectId,
          threadId: owner.threadId,
        }),
      );
      expect(f.selectSession).not.toHaveBeenCalled();
    } finally {
      release();
      await opening;
    }
    expect(f.events).toEqual(["connect", "read"]);
    expect(f.selectSession).toHaveBeenCalledWith({
      projectId: owner.projectId,
      threadId: owner.threadId,
    });
  },
);

it("keeps a user-stopped project blocked until explicit resume", async () => {
  const f = fixture(true, async (resume) => {
    if (!resume) throw Object.assign(Error("stopped"), { code: "CORE_STOPPED" });
  });
  await f.navigation.restoreConversation(owner, "connect");
  expect(f.selectSession).not.toHaveBeenCalled();
  expect(f.command).toHaveBeenCalledWith("connect", {
    projectId: owner.projectId,
    threadId: owner.threadId,
  });
  await f.navigation.restoreConversation(owner, "connect", { resumeScheduling: true });
  expect(f.command).toHaveBeenLastCalledWith("connect", {
    projectId: owner.projectId,
    threadId: owner.threadId,
    resumeScheduling: true,
  });
  expect(f.selectSession).toHaveBeenCalledTimes(1);
});

it("browser reads persisted history without probing a blocked execution owner", async () => {
  const f = fixture(
    false,
    async () => {
      throw Object.assign(Error("old owner"), { code: "migrationBlocked" });
    },
    false,
    true,
  );
  await f.navigation.restoreConversation(owner, "connect");
  expect(f.selectSession).toHaveBeenCalledWith({
    projectId: owner.projectId,
    threadId: owner.threadId,
    persisted: true,
  });
  expect(f.command).not.toHaveBeenCalled();
});

it.each([
  { code: "COMMAND_FAILED" },
  { code: "migrationBlocked", submissionUnknown: true },
  { code: "migrationBlocked", outcome: { kind: "admitted" } },
  { code: "migrationBlocked", outcome: { kind: "unconfirmed" } },
])("does not treat uncertain or unrelated errors as migration blocks: %o", async (failure) => {
  const f = fixture(true, async () => {
    throw Object.assign(Error("connect failed"), failure);
  });
  await f.navigation.restoreConversation(owner, "connect");
  expect(f.selectSession).not.toHaveBeenCalled();
});

it("browser does not activate execution when persisted history is available", async () => {
  const f = fixture(
    false,
    async () => {
      throw Object.assign(Error("activation result unknown"), {
        code: "migrationBlocked",
        submissionUnknown: true,
        commandId: "original",
      });
    },
    false,
    true,
  );
  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(f.command).not.toHaveBeenCalled();
  expect(f.selectSession).toHaveBeenCalledExactlyOnceWith({
    projectId: owner.projectId,
    threadId: owner.threadId,
    persisted: true,
  });
});

it("opens history on an already connected project without launching it again", async () => {
  const f = fixture(true, async () => {
    throw Error("unexpected connect");
  });
  await f.navigation.restoreConversation(owner, "open");
  expect(f.command).not.toHaveBeenCalled();
  expect(f.selectSession).toHaveBeenCalledTimes(1);
});

it("default desktop uses persisted recovery only after a definite migration refusal", async () => {
  const f = fixture(
    true,
    async () => {
      throw Object.assign(Error("old owner"), { code: "migrationBlocked" });
    },
    true,
  );
  await f.navigation.restoreConversation(owner, "connect");
  expect(f.command).toHaveBeenCalledWith("connect", {
    projectId: owner.projectId,
    threadId: owner.threadId,
  });
  expect(f.recoverPersistedHistory).toHaveBeenCalledWith({
    projectId: owner.projectId,
    threadId: owner.threadId,
  });
  expect(f.selectSession).not.toHaveBeenCalled();
});

it.each([
  { code: "COMMAND_FAILED" },
  { code: "migrationBlocked", submissionUnknown: true },
  { code: "MIGRATION_PENDING", outcome: { kind: "unconfirmed" } },
])("default desktop preserves rejected recovery boundary: %o", async (failure) => {
  const f = fixture(
    true,
    async () => {
      throw Object.assign(Error("blocked"), failure);
    },
    true,
  );
  await f.navigation.restoreConversation(owner, "connect");
  expect(f.recoverPersistedHistory.mock.calls.every(([target]) => target === null)).toBe(true);
});

it("default desktop keeps normal opening and explicit scheduling resume on desktop", async () => {
  const f = fixture(true, async () => {}, true);
  await f.navigation.restoreConversation(owner, "open");
  expect(f.command).toHaveBeenCalledWith("open", {
    projectId: owner.projectId,
    threadId: owner.threadId,
  });
  await f.navigation.restoreConversation(owner, "connect", { resumeScheduling: true });
  expect(f.command).toHaveBeenLastCalledWith("connect", {
    projectId: owner.projectId,
    threadId: owner.threadId,
    resumeScheduling: true,
  });
  expect(f.recoverPersistedHistory.mock.calls.every(([target]) => target === null)).toBe(true);
});

it.each([true, false])("restores the backend before Host reads on native=%s", async (native) => {
  const f = fixture(native, async () => {});
  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  f.events.length = 0;
  await f.navigation.restoreConversation(owner, "connect", { connectService: true });
  expect(f.events.filter((name) => name !== "library")).toEqual([
    "connectService",
    "connect",
    "read",
  ]);
});

it("desktop restores execution after displaying persisted history without submitting input", async () => {
  const f = fixture(true, async () => {}, false, true);
  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(f.events).toEqual(["read", "connect", "read"]);
  expect(f.selectSession).toHaveBeenNthCalledWith(1, {
    projectId: owner.projectId,
    threadId: owner.threadId,
    persisted: true,
  });
  expect(f.selectSession).toHaveBeenNthCalledWith(2, {
    projectId: owner.projectId,
    threadId: owner.threadId,
  });
  expect(f.command.mock.calls.map(([name]) => name)).not.toContain("send");
});

it("reads saved history before verification and prewarms once Main verifies the Host", async () => {
  seed.selectedProject = owner.projectId;
  seed.snapshot = {
    connection: { state: "ready" },
    projects: [
      {
        id: owner.projectId,
        root: "/fixture",
        state: {
          connected: false,
          threads: { [owner.threadId]: { id: owner.threadId, persistedHistory: true } },
        },
      },
    ],
  };
  const f = fixture(true, async () => {}, false, true);
  let verified = false;
  f.services.reads!.canPrewarm = () => verified;
  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(f.events).toEqual(["read"]);
  expect(seed.restoration?.pending).toBe(false);
  expect(seed.restoration?.failure).toBeUndefined();
  verified = true;
  f.navigation.synchronizeRestoration();
  await f.navigation.pendingRestoration();
  expect(f.events).toEqual(["read", "read", "connect", "read"]);
  f.navigation.synchronizeRestoration();
  expect(f.command).toHaveBeenCalledTimes(1);
});

it("drops a rejection from the old Host even when the stopped project's Core generation is unchanged", async () => {
  seed.hostGeneration = "old";
  let reject!: (error: Error) => void;
  const connect = vi
    .fn<(resume: boolean) => Promise<void>>()
    .mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    )
    .mockResolvedValue(undefined);
  const f = fixture(true, connect, false, true);
  const first = f.navigation.selectConversation(owner.projectId, owner.threadId);
  await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
  seed.hostGeneration = "new";
  reject(Object.assign(Error("old Host retired"), { code: "CORE_UNAVAILABLE" }));
  await first;
  expect(seed.restoration?.failure).toBeUndefined();

  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(f.events).toEqual(["read", "connect", "read", "connect", "read"]);
  expect(seed.restoration).toMatchObject({
    hostGeneration: JSON.stringify(["host", "new"]),
    connectionGeneration: 0,
    pending: false,
  });
});

it.each([
  { history: true, manual: false, expectedError: false },
  { history: false, manual: false, expectedError: true },
  { history: true, manual: true, expectedError: true },
  {
    history: true,
    manual: false,
    failureFields: { submissionUnknown: true },
    expectedError: true,
  },
  {
    history: true,
    manual: false,
    failureFields: { recovery: { kind: "needsUser" } },
    expectedError: true,
  },
])("reports Host stop only when it affects the request: %o", async (scenario) => {
  const failure = Object.assign(Error("Host stop intent prevents activation"), {
    code: "stopInProgress",
    ...scenario.failureFields,
  });
  const f = fixture(
    true,
    async () => {
      throw failure;
    },
    false,
    scenario.history,
  );
  await f.navigation.restoreConversation(owner, "connect", { resumeScheduling: scenario.manual });
  expect(f.events).toEqual(scenario.history ? ["read", "connect"] : ["connect"]);
  expect(seed.restoration?.pending).toBe(false);
  expect(seed.restoration?.failure).toBe(scenario.expectedError ? failure : undefined);
});

it("does not activate execution for an observe-only desktop", async () => {
  const f = fixture(
    true,
    async () => {
      throw Error("must not activate");
    },
    false,
    true,
  );
  Object.assign(f.services.capabilities!, { mutations: false });
  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(f.events).toEqual(["read"]);
  expect(f.command).not.toHaveBeenCalled();
});

it("leaves a recovering read failure with the observation and cancels it on exit", async () => {
  seed.snapshot = {
    connection: { state: "ready" },
    projects: [{ id: owner.projectId, root: "/fixture", state: { connected: true, threads: {} } }],
  };
  const f = fixture(true, async () => {});
  const busy = Object.assign(Error("busy"), { code: "RESOURCE_BUSY" });
  const cancel = vi.fn();
  Object.assign(f.services.reads!, {
    cancelSessionRecovery: cancel,
    recoveringSession: (cause: unknown) => cause === busy,
  });
  f.selectSession.mockRejectedValueOnce(busy);
  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(seed.restoration).toMatchObject({ pending: false, error: "" });
  expect(f.command).not.toHaveBeenCalled();
  f.navigation.selectDraft(owner.projectId);
  f.navigation.dispose();
  expect(cancel).toHaveBeenCalledWith({ projectId: owner.projectId, threadId: owner.threadId });
  expect(cancel).toHaveBeenCalledTimes(3);
});

it("recovers from stale open Project Core unavailable by refreshing and connecting on retry", async () => {
  seed.snapshot = {
    connection: { state: "ready" },
    projects: [{ id: owner.projectId, root: "/fixture", state: { connected: true, threads: {} } }],
  };
  let hostReady = false;
  const f = fixture(true, async () => {
    hostReady = true;
  });
  const refreshProjects = vi.fn(async () => {
    f.events.push("refresh");
  });
  Object.assign(f.services.reads!, { refreshProjects });
  f.selectSession.mockImplementation(async () => {
    f.events.push("read");
    if (!hostReady) throw new Error("Project Core unavailable");
  });

  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(f.events.filter((event) => event !== "library")).toEqual([
    "read",
    "refresh",
    "read",
    "connect",
    "refresh",
    "read",
  ]);
  expect(seed.restoration).toMatchObject({ pending: false, error: "" });
});

it("retryRestoration reconnects when previous load failed with Project Core unavailable", async () => {
  seed.snapshot = {
    connection: { state: "ready" },
    projects: [{ id: owner.projectId, root: "/fixture", state: { connected: true, threads: {} } }],
  };
  let allowOpen = false;
  const f = fixture(true, async () => {
    allowOpen = true;
  });
  const refreshProjects = vi.fn(async () => {
    f.events.push("refresh");
  });
  Object.assign(f.services.reads!, { refreshProjects });
  f.selectSession.mockImplementation(async () => {
    f.events.push("read");
    if (!allowOpen) throw new Error("Project Core unavailable");
  });

  await f.navigation.restoreConversation(owner, "connect");
  expect(seed.restoration?.failure?.message).toBe("Project Core unavailable");

  f.events.length = 0;
  await f.navigation.retryRestoration();
  expect(f.events.filter((event) => event !== "library")).toEqual(["connect", "refresh", "read"]);
  expect(seed.restoration).toMatchObject({ pending: false, error: "" });
});

it("keeps loaded persisted history when live open still reports Project Core unavailable", async () => {
  const f = fixture(true, async () => {}, false, true);
  Object.assign(f.services.reads!, { refreshProjects: vi.fn(async () => {}) });
  f.selectSession.mockImplementation(async (target) => {
    f.events.push(target?.persisted ? "persisted" : "live");
    if (!target?.persisted) throw new Error("Project Core unavailable");
  });

  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(f.events.filter((event) => event !== "library")).toEqual([
    "persisted",
    "connect",
    "live",
    "persisted",
  ]);
  expect(seed.restoration).toMatchObject({ pending: false, error: "" });
});

it("does not automatically wake Core when an open conversation enters idle hibernation", async () => {
  seed.selectedProject = owner.projectId;
  seed.snapshot = {
    connection: { state: "ready" },
    projects: [
      {
        id: owner.projectId,
        root: "/fixture",
        core: { connectionGeneration: "" },
        scheduling: { suppressed: false, activationError: null },
        state: {
          connected: false,
          hostState: "stopped",
          threads: { [owner.threadId]: { id: owner.threadId, turns: [] } },
        },
      },
    ],
  };
  const f = fixture(true, async () => {}, false, true);
  // Simulate that the conversation was already opened under the previous live Core generation.
  await f.navigation.restoreConversation({ ...owner, connectionGeneration: 1 }, "open");
  f.events.length = 0;

  // Now Host has hibernated the project (connected: false, hostState: "stopped", generation: "").
  f.navigation.synchronizeRestoration();
  await Promise.resolve();
  await Promise.resolve();
  expect(f.events).toEqual([]);
});

it.each(["host", "socket"])(
  "restores an idle empty project after its %s connection changes",
  async (change) => {
    seed.selectedProject = owner.projectId;
    seed.hostGeneration = "old-host";
    seed.connectionId = "old-socket";
    seed.snapshot = {
      connection: { state: "ready" },
      projects: [
        {
          id: owner.projectId,
          root: "/fixture",
          state: { connected: false, hostState: "stopped", threads: {} },
        },
      ],
    };
    const f = fixture(true, async () => {}, false, true, "");
    await f.navigation.restoreConversation(f.navigation.restorationOwner, "open");
    f.events.length = 0;
    f.navigation.synchronizeRestoration();
    expect(f.events).toEqual([]);

    // 模拟新投影的 owner；Core 仍休眠，但旧连接的恢复结果不能满足新连接。
    seed.hostGeneration = change === "host" ? "new-host" : "old-host";
    seed.connectionId = "new-socket";
    Object.assign(f.navigation.restorationOwner, {
      hostGeneration: JSON.stringify(["host", seed.hostGeneration]),
      connectionId: seed.connectionId,
    });
    f.navigation.synchronizeRestoration();
    await f.navigation.pendingRestoration();

    expect(f.events).toEqual(["connect", "read"]);
    expect(seed.restoration).toMatchObject({
      ...f.navigation.restorationOwner,
      pending: false,
      error: "",
    });
    expect(f.selectSession).toHaveBeenLastCalledWith(null);
  },
);

it.each(["host", "socket"])(
  "ignores the old idle project's rejection after a %s handoff restores it",
  async (change) => {
    seed.selectedProject = owner.projectId;
    seed.hostGeneration = "old-host";
    seed.connectionId = "old-socket";
    seed.snapshot = {
      connection: { state: "ready" },
      projects: [
        {
          id: owner.projectId,
          root: "/fixture",
          state: { connected: false, hostState: "stopped", threads: {} },
        },
      ],
    };
    let rejectOld!: (cause: Error) => void;
    const connect = vi
      .fn<(resume: boolean) => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectOld = reject;
          }),
      )
      .mockResolvedValue(undefined);
    const f = fixture(true, connect, false, true, "");
    const original = f.navigation.restoreConversation(
      { ...f.navigation.restorationOwner },
      "connect",
    );
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    seed.hostGeneration = change === "host" ? "new-host" : "old-host";
    seed.connectionId = "new-socket";
    Object.assign(f.navigation.restorationOwner, {
      hostGeneration: JSON.stringify(["host", seed.hostGeneration]),
      connectionId: seed.connectionId,
    });
    f.navigation.synchronizeRestoration();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    await f.navigation.pendingRestoration();
    rejectOld(Object.assign(Error("old connection retired"), { code: "CORE_UNAVAILABLE" }));
    await original;
    expect(seed.restoration).toMatchObject({
      ...f.navigation.restorationOwner,
      pending: false,
      error: "",
    });
    expect(seed.restoration?.failure).toBeUndefined();
  },
);

it.each(["sidebar", "startup", "retry"])(
  "reads saved history from %s before verifying execution",
  async (entry) => {
    seed.selectedProject = owner.projectId;
    seed.snapshot = {
      connection: { state: "ready" },
      projects: [
        { id: owner.projectId, root: "/fixture", state: { connected: true, threads: {} } },
      ],
    };
    const f = fixture(true, async () => {}, false, true);
    f.services.reads!.canPrewarm = () => false;
    const refreshed = vi.fn(async () => {});
    f.services.reads!.refreshProjects = refreshed;
    f.selectSession.mockImplementation(async (target) => {
      if (!target?.persisted) throw new Error("Project Core unavailable");
    });
    if (entry === "sidebar") await f.navigation.selectConversation(owner.projectId, owner.threadId);
    if (entry === "startup") {
      f.navigation.synchronizeRestoration();
      await f.navigation.pendingRestoration();
    }
    if (entry === "retry") {
      await f.navigation.restoreConversation(owner, "connect");
      expect(seed.restoration?.failure?.message).toBe("Project Core unavailable");
      await f.navigation.retryRestoration();
    }
    if (entry !== "retry") expect(refreshed).toHaveBeenCalledOnce();
    expect(f.selectSession).toHaveBeenLastCalledWith({
      projectId: owner.projectId,
      threadId: owner.threadId,
      persisted: true,
    });
    expect(seed.restoration).toMatchObject({ pending: false, error: "" });
    expect(f.command).not.toHaveBeenCalled();
  },
);

it("opens the new live generation when Core acquires the store during a saved read", async () => {
  const f = fixture(
    true,
    async () => {
      throw new Error("duplicate activation");
    },
    false,
    true,
  );
  f.services.reads!.refreshProjects = async () => {
    f.events.push("refresh");
  };
  f.selectSession.mockImplementation(async (target) => {
    if (target?.persisted) throw Object.assign(new Error("busy"), { code: "RESOURCE_BUSY" });
    f.events.push("live");
  });
  await f.navigation.selectConversation(owner.projectId, owner.threadId);
  expect(f.events.filter((event) => event !== "library")).toEqual(["refresh", "live"]);
  expect(seed.restoration).toMatchObject({ pending: false, error: "" });
});

it("connects the foreground empty project without submitting an empty thread ID", async () => {
  const f = fixture(true, async () => {}, false, false, "");
  await f.navigation.restoreConversation({ ...owner, threadId: "" }, "connect");
  expect(f.command).toHaveBeenCalledWith("connect", { projectId: owner.projectId });
  expect(f.selectSession).toHaveBeenCalledExactlyOnceWith(null);
});

it("explicitly resumes an empty project without adding an empty thread identity", async () => {
  const f = fixture(
    true,
    async (resume) => {
      expect(resume).toBe(true);
    },
    false,
    false,
    "",
  );
  await f.navigation.restoreConversation({ ...owner, threadId: "" }, "connect", {
    resumeScheduling: true,
  });
  expect(f.command).toHaveBeenCalledWith("connect", {
    projectId: owner.projectId,
    resumeScheduling: true,
  });
  expect(f.selectSession).toHaveBeenCalledExactlyOnceWith(null);
});

it.each([
  { code: "ACTIVATION_PENDING", expectedError: false },
  { code: "ACTIVATION_BLOCKED", expectedError: false },
  {
    code: "ACTIVATION_BLOCKED",
    failureFields: { activationReason: "activationIncomplete" },
    expectedError: true,
  },
  {
    code: "ACTIVATION_BLOCKED",
    failureFields: { causeCode: "credentialHostRestartRequired" },
    expectedError: true,
  },
  {
    code: "ACTIVATION_BLOCKED",
    failureFields: { causeCode: "workspaceMissing" },
    expectedError: true,
  },
  { code: "ACTIVATION_PENDING", failureFields: { submissionUnknown: true }, expectedError: true },
  {
    code: "ACTIVATION_BLOCKED",
    failureFields: { recovery: { kind: "needsUser" } },
    expectedError: true,
  },
])(
  "keeps loaded persisted history clean when background prewarm returns $code (%o)",
  async ({ code, failureFields, expectedError }) => {
    const failure = Object.assign(Error("项目仍在启动中，请稍后重试。"), {
      code,
      ...failureFields,
    });
    const f = fixture(
      true,
      async () => {
        throw failure;
      },
      false,
      true,
    );
    await f.navigation.selectConversation(owner.projectId, owner.threadId);
    expect(f.events).toEqual(["read", "connect"]);
    expect(seed.restoration?.pending).toBe(false);
    expect(seed.restoration?.failure).toBe(expectedError ? failure : undefined);
    if (expectedError) expect(seed.restoration?.error).toEqual(expect.any(String));
    else expect(seed.restoration?.error).toBe("");
  },
);

it("reports a missing folder once and waits for an explicit retry on the same connection", async () => {
  seed.selectedProject = owner.projectId;
  const failure = Object.assign(Error("Missing workspace"), {
    code: "ACTIVATION_BLOCKED",
    causeCode: "workspaceMissing",
  });
  const f = fixture(
    true,
    async () => {
      throw failure;
    },
    false,
    true,
  );
  await f.navigation.restoreConversation(f.navigation.restorationOwner, "connect");
  expect(seed.restoration?.failure).toBe(failure);
  f.navigation.synchronizeRestoration();
  f.navigation.synchronizeRestoration();
  await f.navigation.pendingRestoration();
  expect(f.events).toEqual(["read", "connect"]);
  await f.navigation.retryRestoration();
  expect(f.events.filter((event) => event === "connect")).toHaveLength(2);
});

it("does not coalesce explicit resumeScheduling into an in-flight passive prewarm", async () => {
  let resolvePassive!: () => void;
  const connectCalls: Array<boolean | undefined> = [];
  const f = fixture(
    true,
    async (resume) => {
      connectCalls.push(resume);
      if (!resume) {
        await new Promise<void>((resolve) => {
          resolvePassive = resolve;
        });
      }
    },
    false,
    true,
  );
  const passive = f.navigation.restoreConversation(owner, "connect");
  await vi.waitFor(() => expect(connectCalls).toEqual([false]));
  const explicit = f.navigation.restoreConversation(owner, "connect", { resumeScheduling: true });
  await explicit;
  expect(connectCalls).toEqual([false, true]);
  resolvePassive();
  await passive;
});

it("retryRestoration does not lift explicit scheduling suppression unless requested", async () => {
  seed.snapshot = {
    connection: { state: "ready" },
    projects: [
      {
        id: owner.projectId,
        root: "/fixture",
        scheduling: { suppressed: true },
        state: { connected: false, hostState: "stopped", threads: {} },
      },
    ],
  };
  const f = fixture(true, async () => {}, false, true);
  await f.navigation.retryRestoration();
  expect(f.command).toHaveBeenCalledWith("connect", {
    projectId: owner.projectId,
    threadId: owner.threadId,
  });

  await f.navigation.retryRestoration({ resumeScheduling: true });
  expect(f.command).toHaveBeenCalledWith("connect", {
    projectId: owner.projectId,
    threadId: owner.threadId,
    resumeScheduling: true,
  });
});

it("commits waitForReady selection when not superseded and cancels on selectDraft", async () => {
  const storage = new Map<string, string>();
  seed.snapshot = {
    connection: { state: "ready" },
    projects: [{ id: owner.projectId, root: "/fixture", state: { connected: true, threads: {} } }],
  };
  let finishOpen!: () => void;
  const f = fixture(true, async () => {}, false, false, "");
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  f.selectSession.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishOpen = resolve;
      }),
  );
  const opening = f.navigation.selectConversation(owner.projectId, "created-thread", {
    waitForReady: true,
  });
  await vi.waitFor(() => expect(f.selectSession).toHaveBeenCalledTimes(1));
  finishOpen();
  await opening;
  expect(storage.get(`areal-gui:thread:${owner.projectId}`)).toBe("created-thread");

  let finishCancelled!: () => void;
  f.selectSession.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishCancelled = resolve;
      }),
  );
  const cancelled = f.navigation.selectConversation(owner.projectId, "cancelled-thread", {
    waitForReady: true,
  });
  await vi.waitFor(() => expect(f.selectSession).toHaveBeenCalledTimes(2));
  f.navigation.selectDraft(owner.projectId);
  finishCancelled();
  await cancelled;
  expect(storage.has(`areal-gui:thread:${owner.projectId}`)).toBe(false);

  let finishReconnected!: () => void;
  f.selectSession.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishReconnected = resolve;
      }),
  );
  const reconnected = f.navigation.selectConversation(owner.projectId, "stale-host-thread", {
    waitForReady: true,
  });
  await vi.waitFor(() => expect(f.selectSession).toHaveBeenCalledTimes(3));
  seed.hostGeneration = "next-host";
  finishReconnected();
  await reconnected;
  expect(storage.has(`areal-gui:thread:${owner.projectId}`)).toBe(false);

  let finishDisposed!: () => void;
  f.selectSession.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishDisposed = resolve;
      }),
  );
  const disposed = f.navigation.selectConversation(owner.projectId, "disposed-thread", {
    waitForReady: true,
  });
  await vi.waitFor(() => expect(f.selectSession).toHaveBeenCalledTimes(4));
  f.navigation.dispose();
  finishDisposed();
  await disposed;
  expect(storage.has(`areal-gui:thread:${owner.projectId}`)).toBe(false);
});

it("recovers through persisted fallback when live local open hits CORE_CONNECTION_TIMEOUT", async () => {
  seed.snapshot = {
    connection: { state: "ready" },
    projects: [
      {
        id: owner.projectId,
        root: "/fixture",
        state: { connected: true, hostState: "ready", threads: {} },
      },
    ],
  };
  const f = fixture(true, async () => {}, false, true, "");
  let calls = 0;
  let sawPersistedFallback = false;
  f.selectSession.mockImplementation(async (target?: { persisted?: boolean } | null) => {
    calls += 1;
    if (calls === 1) {
      throw Object.assign(new Error("等待项目连接超时，请稍后重试。"), {
        code: "CORE_CONNECTION_TIMEOUT",
        stage: "core_connect",
        retryable: true,
      });
    }
    if (calls === 2) {
      expect(target?.persisted).toBe(true);
      sawPersistedFallback = true;
    }
  });
  await f.navigation.selectConversation(owner.projectId, "t-timeout", { waitForReady: true });
  expect(sawPersistedFallback).toBe(true);
  expect(calls).toBeGreaterThanOrEqual(2);
  expect(f.navigation.restoration?.error ?? "").toBe("");
  f.navigation.dispose();
});

it("commits cold selection immediately and ignores late completion after switching back", async () => {
  vi.useFakeTimers();
  try {
    seed.snapshot = {
      connection: { state: "ready" },
      projects: [
        {
          id: owner.projectId,
          root: "/fixture",
          state: {
            connected: true,
            threads: { "thread-a": { id: "thread-a", turns: [] } },
          },
        },
      ],
    };
    const f = fixture(true, async () => {}, false, true, "thread-a");
    const committedThreads: string[] = [];
    vi.stubGlobal("localStorage", {
      getItem: (key: string) =>
        key === "areal-gui:project"
          ? owner.projectId
          : key === `areal-gui:thread:${owner.projectId}`
            ? "thread-a"
            : null,
      setItem: (key: string, value: string) => {
        if (key === `areal-gui:thread:${owner.projectId}`) committedThreads.push(value);
      },
    });
    Object.assign(f.services.reads!, { hasCachedSession: () => false });
    let finish!: () => void;
    f.selectSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const switching = f.navigation.selectConversation(owner.projectId, "thread-b");
    expect(committedThreads).toEqual(["thread-b"]);
    await vi.advanceTimersByTimeAsync(1);
    await f.navigation.selectConversation(owner.projectId, "thread-a");
    await vi.advanceTimersByTimeAsync(5000);
    finish();
    await switching;
    expect(committedThreads).toEqual(["thread-b", "thread-a"]);
    f.navigation.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it("projects execution worktree scheduling suppression independently from the logical project", () => {
  seed.snapshot = {
    connection: { state: "ready" },
    projects: [
      {
        id: owner.projectId,
        root: "/fixture",
        scheduling: { suppressed: false },
        state: {
          connected: true,
          hostState: "ready",
          threads: {
            "wt-paused": {
              id: "wt-paused",
              executionRoot: "/fixture-wt-paused",
              executionConnected: false,
              executionHostState: "ready",
              executionSchedulingSuppressed: true,
            },
          },
        },
      },
    ],
  };
  const paused = fixture(true, async () => {}, false, false, "wt-paused");
  expect(paused.navigation.project?.scheduling?.suppressed).toBe(true);
  expect(paused.navigation.project?.state?.hostState).toBe("ready");
  paused.navigation.dispose();

  seed.snapshot = {
    connection: { state: "ready" },
    projects: [
      {
        id: owner.projectId,
        root: "/fixture",
        scheduling: { suppressed: true },
        state: {
          connected: false,
          hostState: "stopped",
          threads: {
            "wt-live": {
              id: "wt-live",
              executionRoot: "/fixture-wt-live",
              executionConnected: true,
              executionHostState: "ready",
              executionSchedulingSuppressed: false,
            },
          },
        },
      },
    ],
  };
  const live = fixture(true, async () => {}, false, false, "wt-live");
  expect(live.navigation.project?.scheduling?.suppressed).toBe(false);
  expect(live.navigation.project?.state?.connected).toBe(true);
  live.navigation.dispose();
});

it.each(["hidden", "missing", "unavailable"])(
  "skips a %s saved workspace on launch but permits an intentional cold read",
  async (condition) => {
    seed.snapshot = {
      connection: { state: "ready" },
      library: { projects: { [owner.projectId]: { hidden: condition === "hidden" } } },
      unavailableWorkspaceIds: condition === "missing" ? ["canonical"] : [],
      projects: [
        {
          id: owner.projectId,
          hostProjectId: "canonical",
          root: "/deleted",
          state: {
            connected: false,
            hostState: condition === "unavailable" ? "unavailable" : "stopped",
            threads: {},
          },
        },
      ],
    };
    const f = fixture(true, async () => {}, false, true);
    expect(f.navigation.project).toBeUndefined();
    f.navigation.synchronizeSelection();
    f.navigation.synchronizeRestoration();
    expect(f.events).toEqual([]);
    await f.navigation.selectConversation(owner.projectId, owner.threadId);
    expect(f.selectSession).toHaveBeenCalledWith({
      projectId: owner.projectId,
      threadId: owner.threadId,
      persisted: true,
    });
  },
);

it("rejects a stale restoration callback before it can reselect a cold same-project thread", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture(false, async () => {}, false, true, "thread-3");
    const cold = f.navigation.restorationOwner;
    f.selectSession.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(resolve, 900)),
    );
    const opening = f.navigation.selectConversation(owner.projectId, "thread-3");
    await f.navigation.selectConversation(owner.projectId, "thread-4");
    await vi.advanceTimersByTimeAsync(900);
    await opening;
    await f.navigation.restoreConversation(cold, "connect");
    expect(f.selectSession.mock.calls.map(([target]) => target?.threadId)).toEqual([
      "thread-3",
      "thread-4",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

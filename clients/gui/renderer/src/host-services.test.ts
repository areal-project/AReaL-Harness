import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  HostClientOptions,
  HostReadCache,
  JsonObject,
  SessionRead,
  ShellProject,
  SourceNavigation,
} from "@areal/client";
import { createHostReadServices, disposeHostReadServices } from "./host-services.js";
import {
  configurationIdentity,
  createHostSnapshotProjector,
  settleHostCommand,
} from "./host-snapshot.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { call, type Action, type PlatformServices, type Snapshot } from "./services.js";
import { PlatformReadProvider } from "./PlatformReadContext.js";
import { useConversationHistory } from "./ConversationHistory.js";
import { draftModelOptions, draftModelSelection } from "./lib/draftModelSelection.js";
import { resolveDraftProfile } from "./ProfileDetails.js";
import { restoredCliProjectId } from "./state/useSessionNavigation.js";
import { recoveredOutcome } from "./recoveryPresentation.js";
import { ProjectMigrationNotice } from "./views/ProjectMigrationNotice.js";
vi.mock("./i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: (id: string) => id }) }));
it("presents a rejected oversized input with its actionable limit", () => {
  let failure: unknown;
  try {
    settleHostCommand({
      commandId: "original",
      admissionState: "rejected",
      error: { code: "INPUT_LIMIT_EXCEEDED" },
    });
  } catch (error) {
    failure = error;
  }
  expect(failure).toMatchObject({
    commandId: "original",
    submissionUnknown: false,
    code: "INPUT_LIMIT_EXCEEDED",
  });
  expect(currentErrorText(failure)).toContain("1 MiB");
});
it("presents a rejected unsupported reasoning effort without marking it unknown", () => {
  let failure: unknown;
  try {
    settleHostCommand({
      commandId: "original",
      admissionState: "rejected",
      error: { code: "MODEL_REASONING_EFFORT_UNSUPPORTED" },
    });
  } catch (error) {
    failure = error;
  }
  expect(failure).toMatchObject({
    submissionUnknown: false,
    code: "MODEL_REASONING_EFFORT_UNSUPPORTED",
  });
  expect(currentErrorText(failure)).toContain("推理强度");
});
const connection = {
  hostId: "host",
  hostGeneration: "host-gen",
  connectionId: "connection",
  gatewayGeneration: "gateway-gen",
};
const project = {
  projectId: "canonical",
  alias: { sourceId: "source", projectId: "alias" },
  workspace: "/canonical",
  projectless: false,
  state: "ready",
  serviceGeneration: "core-gen",
  summaries: {
    state: "fresh",
    items: [{ id: "thread", name: "Host title", desktop: { archived: false } }],
  },
  attention: { state: "unknown" },
} satisfies ShellProject;
const navigation = {
  sourceId: "source",
  preferences: { sidebarSort: "manual" },
  settings: {},
  state: "available",
  bindings: [{ projectId: "canonical", alias: "alias", projectless: false }],
  projects: { alias: { title: "Host project title" } },
  threads: {},
  projectOrder: ["alias"],
  sections: [],
  sidebarThreadOrder: [],
  sidebarRevision: 1,
} satisfies SourceNavigation;
const identity = {
  connectionId: connection.connectionId,
  gatewayGeneration: connection.gatewayGeneration,
  subscriptionId: "session",
  projectId: "canonical",
  serviceGeneration: "core-gen",
  threadId: "thread",
  view: "conversation",
  sequence: 0,
};
const entry = {
  sourceThreadId: "original-thread",
  sourceTurnId: "original-turn",
  sourceItemId: "original-item",
  sourceTurnStatus: "completed",
  turn: { id: "original-turn", status: "completed" },
  item: {
    id: "original-item",
    type: "userMessage",
    content: [{ type: "image", media: { uri: "core://native/media" } }],
  },
};
const observation = {
  thread: {
    id: "thread",
    name: "Host thread",
    turns: [
      {
        id: "latest-turn",
        status: "completed",
        items: [{ id: "latest-item", type: "dynamicToolCall", arguments: { native: [1, 2] } }],
      },
    ],
  },
  history: { snapshotId: "history", complete: false, nextCursor: "native-older" },
};
function until(services: PlatformServices) {
  return new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => {
      stop();
      reject(new Error("Projection deadline"));
    }, 2000);
    const accept = (snapshot: Snapshot) => {
      if (snapshot.connection?.state === "ready") {
        clearTimeout(deadline);
        stop();
        resolve();
      }
    };
    const stop = services.onState(accept);
    void services.snapshot().then(accept);
  });
}
function transport(
  native: unknown = observation,
  page: (params: Record<string, unknown>) => unknown = () => ({
    snapshotId: "history",
    complete: true,
    nextCursor: null,
    data: [entry],
  }),
  shell: unknown = { projects: [project], navigation: [navigation] },
) {
  const requests: {
    method: string;
    params: Record<string, unknown>;
    context?: { projectId: string; serviceGeneration?: string };
  }[] = [];
  let event: (value: unknown) => void = () => {};
  let sessionSequence = 0;
  const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
    event = lifecycle.onEvent;
    return {
      identity: connection,
      transport: {
        close() {},
        async request(method, params, context) {
          requests.push({ method, params, context });
          if (method === "shell.subscribe")
            return {
              ...identity,
              subscriptionId: "shell",
              snapshot: shell,
            };
          if (method === "session.open")
            return { ...identity, ...context, threadId: params.threadId, snapshot: native };
          if (method === "session.history")
            return { ...identity, sequence: sessionSequence, page: page(params) };
          return { closed: true };
        },
      },
    };
  };
  return {
    factory,
    requests,
    send(value: unknown) {
      if (
        typeof value === "object" &&
        value !== null &&
        "event" in value &&
        value.event === "session.updated" &&
        "sequence" in value &&
        typeof value.sequence === "number"
      )
        sessionSequence = value.sequence;
      event(value);
    },
  };
}
function options(factory: NonNullable<HostClientOptions["transport"]>): HostClientOptions {
  return {
    origin: "areal-ui://app",
    bootstrap: async () => {
      throw new Error("Unused bootstrap");
    },
    transport: factory,
  };
}

it("keeps the first shell baseline and automatic transport retry in loading", async () => {
  const wire = transport();
  let release!: () => void;
  const baseline = new Promise<void>((resolve) => {
    release = resolve;
  });
  const states: string[] = [];
  const services = createHostReadServices(
    undefined,
    options(async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        transport: {
          ...base.transport,
          async request(method, params, context) {
            if (method === "shell.subscribe") await baseline;
            return base.transport.request(method, params, context);
          },
        },
      };
    }),
  );
  const unsubscribe = services.onState((value) => states.push(value.connection!.state));
  try {
    await vi.waitFor(() => expect(services.reads!.status().connection).toBe("ready"));
    expect((await services.snapshot()).connection?.state).toBe("connecting");
    release();
    await until(services);
    expect(states).not.toContain("unavailable");
  } finally {
    release();
    unsubscribe();
    disposeHostReadServices(services);
  }
  const retrying = createHostReadServices(
    undefined,
    options(async () => {
      throw new Error("temporary transport failure");
    }),
  );
  try {
    await vi.waitFor(() => expect(retrying.reads!.status().connection).toBe("offline"));
    expect((await retrying.snapshot()).connection?.state).toBe("connecting");
  } finally {
    disposeHostReadServices(retrying);
  }
});

it("preserves confirmed desktop failure and its recovery while the shell is unavailable", async () => {
  const failure: NonNullable<Snapshot["connection"]> = {
    state: "unavailable",
    recovery: "check",
    message: "Original operation needs attention",
  };
  const desktop = {
    snapshot: async () => ({ projects: [], connection: failure }),
    onState: () => () => {},
  } as unknown as PlatformServices;
  const services = createHostReadServices(
    desktop,
    options(async () => {
      throw new Error("transport unavailable");
    }),
  );
  try {
    await vi.waitFor(async () => expect((await services.snapshot()).connection).toEqual(failure));
  } finally {
    disposeHostReadServices(services);
  }
});

it("writes the file-opening preference once through Host and returns the selected application", async () => {
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  const wire = transport();
  const fileOpen = vi.fn(async () => ({
    targets: [{ id: "finder", label: "Finder" }],
    preferred: "system",
    preferredLabel: "System",
  }));
  const write = vi.fn(async (method, _params, _context, commandId) => ({
    method,
    commandId,
    admissionState: "accepted",
    submissionUnknown: false,
    receipt: { ...navigation, settings: { fileOpenTarget: "finder" } },
  }));
  const services = createHostReadServices(
    {
      snapshot: async () => ({ projects: [] }),
      onState: () => () => {},
      theme: async () => ({ dark: false, id: "light" }),
      onTheme: () => () => {},
      fileOpen,
    },
    options(async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        identity: { ...base.identity, writeMethods: ["library.command"] },
        transport: { ...base.transport, write },
      };
    }),
  );
  try {
    await until(services);
    await expect(
      services.fileOpen!({ operation: "setDefault", target: "finder" }),
    ).resolves.toMatchObject({ preferred: "finder", preferredLabel: "Finder" });
    expect(fileOpen.mock.calls).toEqual([[{ operation: "targets" }]]);
    expect(write.mock.calls).toEqual([
      [
        "library.command",
        { operation: "settings", key: "fileOpenTarget", value: "finder" },
        null,
        expect.any(String),
      ],
    ]);
  } finally {
    page.dispatchEvent(new Event("pagehide"));
    vi.unstubAllGlobals();
  }
});

it("reads queued attachment bytes from the original Host project in bounded chunks", async () => {
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  const wire = transport();
  const uri = `areal://blob/${"a".repeat(64)}`;
  const limit = 256 * 1024;
  const offsets: number[] = [];
  const services = createHostReadServices(
    undefined,
    options(async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        identity: { ...base.identity, writeMethods: ["attachment.read"] },
        transport: {
          ...base.transport,
          async write(method, params, context) {
            expect(method).toBe("attachment.read");
            expect(context).toEqual({ projectId: "canonical", serviceGeneration: "core-gen" });
            expect(params).toMatchObject({ threadId: "thread", uri });
            const offset = Number(params.offset);
            offsets.push(offset);
            return {
              ...context,
              threadId: "thread",
              uri,
              mimeType: "application/octet-stream",
              offset,
              totalBytes: limit + 1,
              nextOffset: offset === 0 ? limit : null,
              base64: btoa(offset === 0 ? "A".repeat(limit) : "Z"),
            };
          },
        },
      };
    }),
  );
  try {
    await until(services);
    const result = await call(services, "media", {
      projectId: "alias",
      threadId: "thread",
      operation: "read",
      uri,
    });
    expect(offsets).toEqual([0, limit]);
    expect(result.mime).toBe("application/octet-stream");
    expect(result.bytes).toHaveLength(limit + 1);
    expect(result.bytes[limit - 1]).toBe(65);
    expect(result.bytes[limit]).toBe(90);
  } finally {
    page.dispatchEvent(new Event("pagehide"));
    vi.unstubAllGlobals();
  }
});

it("reports degraded workbench capabilities independently of the running Host until each recovers", async () => {
  const wire = transport();
  const failed = new Set(["providers.read", "worktree.project.add"]);
  let releaseFailure: (() => void) | undefined;
  let holdProvider = false;
  const services = createHostReadServices(
    undefined,
    options(async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        status: {
          hostId: "host",
          generation: "host-gen",
          state: "running",
          projects: [],
          restartPending: false,
          stopIntent: false,
          capabilities: [],
        },
        identity: { ...base.identity, writeMethods: [...failed] },
        transport: {
          ...base.transport,
          async write(method) {
            if (failed.has(method)) {
              if (method === "providers.read" && holdProvider)
                await new Promise<void>((resolve) => {
                  releaseFailure = resolve;
                });
              throw Object.assign(new Error("Host command failed"), {
                code: "CAPABILITY_UNAVAILABLE",
              });
            }
            return method === "providers.read"
              ? { data: [] }
              : { projectId: "0123456789abcdef01234567" };
          },
        },
      };
    }),
  );
  try {
    await until(services);
    const add = () => services.chooseProject((register) => register("/fixture/workspace"));
    const providers = () => services.workbench!.call("providers", { operation: "list" });
    const status = services.reads!.status;
    const changed = vi.fn();
    const unsubscribe = services.reads!.subscribe(changed);
    expect(status()).toMatchObject({ connection: "ready", value: { state: "running" } });
    await expect(add()).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(status()).toMatchObject({
      connection: "ready",
      value: { state: "running" },
      degraded: true,
    });
    expect(changed).toHaveBeenCalled();
    await expect(providers()).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    failed.delete("worktree.project.add");
    await add();
    expect(status()).toMatchObject({ degraded: true });
    holdProvider = true;
    const stale = providers();
    await vi.waitFor(() => expect(releaseFailure).toBeDefined());
    failed.delete("providers.read");
    await providers();
    expect(status()).not.toHaveProperty("degraded", true);
    releaseFailure!();
    await expect(stale).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(status()).not.toHaveProperty("degraded", true);
    unsubscribe();
  } finally {
    disposeHostReadServices(services);
  }
});

it("registers a browser-selected project through Host and refreshes the Shell", async () => {
  const wire = transport();
  const register = vi.fn().mockResolvedValue({ projectId: "0123456789abcdef01234567" });
  const services = createHostReadServices(
    undefined,
    options(async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        identity: { ...base.identity, writeMethods: ["worktree.project.add"] },
        transport: { ...base.transport, write: register },
      };
    }),
  );
  try {
    await until(services);
    const previous = wire.requests.filter((call) => call.method === "shell.subscribe").length;
    expect(await services.chooseProject(async () => null)).toBeNull();
    expect(register).not.toHaveBeenCalled();
    expect(await services.chooseProject((registerPath) => registerPath("/fixture/workspace"))).toBe(
      "0123456789abcdef01234567",
    );
    expect(register).toHaveBeenCalledWith(
      "worktree.project.add",
      { root: "/fixture/workspace", sourceId: "source" },
      null,
      undefined,
    );
    expect(wire.requests.filter((call) => call.method === "shell.subscribe")).toHaveLength(
      previous + 1,
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("bounded read recovery", () => {
  const target = { projectId: "alias", threadId: "thread" };
  const verified = {
    projects: [],
    verifiedDesktopHost: { hostId: connection.hostId, generation: connection.hostGeneration },
  };
  const busy = { code: "RESOURCE_BUSY", message: "busy" };
  let services: PlatformServices;
  afterEach(() => {
    disposeHostReadServices(services);
    vi.useRealTimers();
  });
  async function setup(snapshot = vi.fn<() => Promise<Snapshot>>().mockResolvedValue(verified)) {
    vi.useFakeTimers();
    const wire = transport();
    const write = vi.fn();
    const open = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    let push!: (value: Snapshot) => void;
    let disconnect!: () => void;
    services = createHostReadServices(
      {
        snapshot,
        onState(listener) {
          push = listener;
          return () => {};
        },
        theme: async () => ({ dark: true, id: "dark" }),
        onTheme: () => () => {},
      },
      options(async (lifecycle) => {
        disconnect = lifecycle.onClose;
        const base = await wire.factory(lifecycle);
        return {
          identity: {
            ...connection,
            writeMethods: ["session.send", "session.configure"],
            sessionOpenAuto: true,
            persistedHistory: true,
          },
          transport: {
            ...base.transport,
            write,
            async request(method, params, context) {
              if (method === "session.openPersisted")
                return {
                  ...identity,
                  snapshot: observation,
                  access: { kind: "persisted", readOnly: true, snapshotId: "saved" },
                };
              if (method === "session.open") await open();
              return base.transport.request(method, params, context);
            },
          },
        };
      }),
    );
    await until(services);
    const reads = services.reads!;
    const current = async () => (await services.snapshot()).projects[0];
    const invalidate = async (error = busy) => {
      open.mockRejectedValueOnce(error);
      wire.send({ ...identity, event: "session.invalidated", sequence: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect((await current()).observationErrors.thread).toMatchObject({
        code: error.code,
        connectionGeneration: "core-gen",
      });
    };
    return { reads, current, invalidate, open, write, push, wire, disconnect };
  }

  it("recovers the same generation with read-only exponential backoff", async () => {
    const { reads, current, invalidate, open, write } = await setup();
    await reads.selectSession(target);
    await invalidate();
    open.mockRejectedValueOnce(busy);
    await vi.advanceTimersByTimeAsync(249);
    expect(open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(open).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect((await current()).observationErrors).toEqual({});
    expect((await current()).conversationReads.thread.state).toBe("fresh");
    expect(write).not.toHaveBeenCalled();
  });

  it("recovers a cached preview and releases only its own failure", async () => {
    const { reads, current, open } = await setup();
    await reads.selectSession(target);
    await reads.selectSession(null);
    open.mockRejectedValueOnce(busy);
    await expect(reads.selectSession(target)).rejects.toBe(busy);
    expect((await current()).conversationReads.thread.state).toBe("stale");
    expect(reads.recoveringSession?.(busy)).toBe(true);
    expect(reads.recoveringSession?.({ ...busy })).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(reads.recoveringSession?.(busy)).toBe(false);
    expect((await current()).observationErrors).toEqual({});
  });

  it("drops pending retries on navigation cancellation and disposal", async () => {
    const snapshot = vi.fn<() => Promise<Snapshot>>().mockRejectedValue(busy);
    const { reads, invalidate, open } = await setup(snapshot);
    await reads.selectSession(target);
    await invalidate();
    reads.cancelSessionRecovery?.();
    await vi.advanceTimersByTimeAsync(250);
    expect(open).toHaveBeenCalledTimes(2);
    disposeHostReadServices(services);
    await vi.advanceTimersByTimeAsync(5000);
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it("accelerates on fresh shell, coalesces and drops late A after A → B → A", async () => {
    const { reads, invalidate, open, wire, current } = await setup();
    const visit = async () => {
      await reads.selectSession({ ...target, threadId: "other" });
      await reads.selectSession(target);
    };
    await reads.selectSession(target);
    await invalidate();
    await visit();
    await vi.advanceTimersByTimeAsync(5000);
    expect(open).toHaveBeenCalledTimes(4);
    await invalidate();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    open.mockReturnValueOnce(pending);
    await reads.refreshProjects!();
    await reads.refreshProjects!();
    expect(open).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(5000);
    expect(open).toHaveBeenCalledTimes(6);
    await visit();
    const closes = () => wire.requests.filter((req) => req.method === "subscription.close").length;
    const before = closes();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(closes()).toBe(before + 1);
    expect((await current()).conversationReads.thread.state).toBe("fresh");
  });

  const shellUpdate = (serviceGeneration: string) => ({
    ...identity,
    subscriptionId: "shell",
    event: "shell.updated",
    sequence: 1,
    delta: {
      projects: { upsert: [{ ...project, serviceGeneration }], remove: [] },
      navigation: { upsert: [], remove: [] },
    },
  });
  it("upgrades persisted history on a later refresh after exhausting live retries", async () => {
    const { reads, current, open, wire } = await setup();
    const stopped = shellUpdate("core-gen");
    wire.send({
      ...stopped,
      delta: {
        ...stopped.delta,
        projects: { upsert: [{ ...project, state: "stopped" }], remove: [] },
      },
    });
    await reads.selectSession({ ...target, persisted: true });
    expect((await current()).state.threads.thread).toMatchObject({ persistedHistory: true });
    open.mockRejectedValue(busy);
    await reads.refreshProjects!();
    await vi.advanceTimersByTimeAsync(1750);
    expect(open).toHaveBeenCalledTimes(4);
    open.mockResolvedValue(undefined);
    await reads.refreshProjects!();
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(5);
    expect((await current()).conversationReads.thread.state).toBe("fresh");
  });

  it("reports exhaustion to a selection joining the final retry", async () => {
    const { reads, open, invalidate } = await setup();
    await reads.selectSession(target);
    await invalidate();
    let reject!: (error: unknown) => void;
    open
      .mockRejectedValueOnce(busy)
      .mockRejectedValueOnce(busy)
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, fail) => {
            reject = fail;
          }),
      );
    await vi.advanceTimersByTimeAsync(1750);
    const joined = reads.selectSession(target);
    expect(open).toHaveBeenCalledTimes(5);
    const last = { ...busy };
    reject(last);
    await expect(joined).rejects.toBe(last);
    expect(reads.recoveringSession?.(last)).toBe(false);
  });

  it("preserves backoff across unrelated navigation updates", async () => {
    const { reads, open, invalidate, wire } = await setup();
    await reads.selectSession(target);
    await invalidate();
    wire.send({
      ...shellUpdate("core-gen"),
      delta: {
        projects: { upsert: [], remove: [] },
        navigation: { upsert: [{ ...navigation, sidebarRevision: 2 }], remove: [] },
      },
    });
    await vi.advanceTimersByTimeAsync(249);
    expect(open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("keeps the stale preview when reselecting the same aliased thread", async () => {
    const { reads, current, invalidate } = await setup();
    await reads.selectSession(target);
    await invalidate();
    reads.cancelSessionRecovery?.(target);
    expect((await current()).conversationReads.thread?.state).toBe("stale");
  });

  it("handles a shell update while publishing the failure", async () => {
    const { reads, current, open, wire } = await setup();
    await reads.selectSession(target);
    services.onState((state) => {
      if (state.projects[0]?.observationErrors.thread) wire.send(shellUpdate("core-gen"));
    });
    open.mockRejectedValueOnce(busy);
    wire.send({ ...identity, event: "session.invalidated", sequence: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect((await current()).conversationReads.thread.state).toBe("fresh");
  });

  it.each(["connection", "generation"])(
    "replaces an in-flight auto retry on %s change",
    async (change) => {
      const { reads, current, invalidate, open, wire, disconnect } = await setup();
      await reads.selectSession({ ...target, mode: "auto" });
      await invalidate();
      let reject!: (error: unknown) => void;
      const pending = new Promise<void>((_, fail) => {
        reject = fail;
      });
      open.mockReturnValueOnce(pending);
      await vi.advanceTimersByTimeAsync(250);
      expect(open).toHaveBeenCalledTimes(3);
      if (change === "connection") disconnect();
      else wire.send(shellUpdate("next"));
      await vi.advanceTimersByTimeAsync(0);
      expect(open).toHaveBeenCalledTimes(4);
      reject(busy);
      await vi.advanceTimersByTimeAsync(5000);
      expect(open).toHaveBeenCalledTimes(4);
      expect((await current()).conversationReads.thread).toMatchObject({
        state: "fresh",
        connectionGeneration: change === "connection" ? "core-gen" : "next",
      });
    },
  );

  it.each(["UNAUTHORIZED", "THREAD_ARCHIVED", "CORRUPT", "RESOURCE_BUSY"])(
    "bounds retries for %s and retains the failure",
    async (code) => {
      const { reads, current, invalidate, open } = await setup();
      await reads.selectSession(target);
      await invalidate({ ...busy, code });
      open.mockRejectedValue({ ...busy, code });
      await vi.advanceTimersByTimeAsync(60000);
      await reads.refreshProjects!();
      expect(open).toHaveBeenCalledTimes(code === "RESOURCE_BUSY" ? 5 : 2);
      expect((await current()).observationErrors.thread.code).toBe(code);
    },
  );

  it("ignores a late initial Main snapshot after a verified push", async () => {
    let resolve!: (value: Snapshot) => void;
    const initial = new Promise<Snapshot>((done) => {
      resolve = done;
    });
    const { reads, push } = await setup(vi.fn(() => initial));
    push(verified);
    resolve({ projects: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(reads.canPrewarm!()).toBe(true);
    push({ projects: [] });
    expect(reads.canPrewarm!()).toBe(false);
  });

  it.each([true, false])(
    "bounds initial Main retries with eventual success %s",
    async (recover) => {
      const snapshot = vi.fn<() => Promise<Snapshot>>().mockRejectedValue(busy);
      const { reads } = await setup(snapshot);
      expect(reads.canPrewarm!()).toBe(false);
      if (recover) snapshot.mockResolvedValue(verified);
      await vi.advanceTimersByTimeAsync(60000);
      expect(snapshot).toHaveBeenCalledTimes(recover ? 2 : 4);
      expect(reads.canPrewarm!()).toBe(recover);
    },
  );
});

it("projects a failed initial read with its owner and clears it on a successful retry", async () => {
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  let fail = true;
  let readGate: Promise<void> | undefined;
  const wire = transport();
  const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
    const base = await wire.factory(lifecycle);
    return {
      ...base,
      transport: {
        ...base.transport,
        async request(method, params, context) {
          if (method === "session.open" && fail) throw Error("history read failed");
          if (method === "session.open") await readGate;
          return base.transport.request(method, params, context);
        },
      },
    };
  };
  const services = createHostReadServices(undefined, options(factory));
  try {
    await until(services);
    await expect(
      services.reads!.selectSession({ projectId: "alias", threadId: "thread" }),
    ).rejects.toThrow("history read failed");
    const failed = (await services.snapshot()).projects[0];
    expect(failed.observationErrors.thread).toMatchObject({
      message: "history read failed",
      connectionGeneration: "core-gen",
    });
    expect(failed.conversationReads.thread.state).toBe("unavailable");
    fail = false;
    let release!: () => void;
    readGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const retry = services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    try {
      const loading = (await services.snapshot()).projects[0];
      expect(loading.observationErrors).toEqual({});
      expect(loading.conversationReads.thread.state).toBe("loading");
    } finally {
      release();
      await retry;
    }
    const recovered = (await services.snapshot()).projects[0];
    expect(recovered.observationErrors).toEqual({});
    expect(recovered.conversationReads.thread.state).toBe("fresh");
    expect(recovered.state.threads.thread.id).toBe("thread");
    fail = true;
    wire.send({ ...identity, event: "session.invalidated", sequence: 1 });
    await vi.waitFor(async () =>
      expect((await services.snapshot()).projects[0].observationErrors.thread).toMatchObject({
        message: "history read failed",
        connectionGeneration: "core-gen",
      }),
    );
    expect((await services.snapshot()).projects[0].state.threads.thread.id).toBe("thread");
    wire.send({
      ...identity,
      subscriptionId: "shell",
      event: "shell.updated",
      sequence: 1,
      delta: {
        projects: { upsert: [{ ...project, serviceGeneration: "new-gen" }], remove: [] },
        navigation: { upsert: [], remove: [] },
      },
    });
    await vi.waitFor(async () =>
      expect((await services.snapshot()).projects[0].observationErrors.thread).toMatchObject({
        connectionGeneration: "new-gen",
      }),
    );
  } finally {
    page.dispatchEvent(new Event("pagehide"));
    vi.unstubAllGlobals();
  }
});

it("recovers a deferred worktree receipt through its stopped logical owner after reload", async () => {
  const requestId = crypto.randomUUID();
  const wire = transport(
    { ...observation, thread: { ...observation.thread, id: "cold" } },
    undefined,
    {
      projects: [
        { ...project, state: "stopped", serviceGeneration: undefined },
        {
          ...project,
          projectId: "checkout",
          logicalProjectId: project.projectId,
          alias: undefined,
          workspace: "/checkout",
          summaries: {
            ...project.summaries,
            items: [{ ...project.summaries.items[0], id: "cold" }],
          },
        },
      ],
      navigation: [navigation],
    },
  );
  const write = vi.fn(
    async (method: string, params: JsonObject, context: { projectId: string } | null) => {
      if (method !== "command.read") throw new Error(method);
      return context?.projectId === "canonical"
        ? {
            commandId: params.commandId,
            executionProjectId: "checkout",
            threadId: "cold",
            preparationPhase: "accepted",
            turnId: "original",
            storedAtMs: 5,
            receiptSequence: 3,
          }
        : { commandId: params.commandId, admissionState: "notFound", submissionUnknown: false };
    },
  );
  const services = createHostReadServices(
    undefined,
    options(async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        identity: {
          ...base.identity,
          deferredSendV1: true,
          writeMethods: ["session.sendDeferred", "command.read", "command.cancel"],
        },
        transport: { ...base.transport, write },
      };
    }),
  );
  try {
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "cold" });
    expect(
      wire.requests.some((r) => r.method === "session.open" && r.context?.projectId === "checkout"),
    ).toBe(true);
    const expected = {
      accepted: true,
      threadId: "cold",
      turnId: "original",
      operation: { method: "turn/start", requestId, target: { kind: "thread", threadId: "cold" } },
    };
    expect(await call(services, "reconcile", { projectId: "alias", requestId })).toMatchObject({
      outcomes: { [requestId]: expected },
    });
    expect(write).toHaveBeenCalledWith(
      "command.read",
      { commandId: requestId },
      { projectId: "canonical" },
    );
    expect(
      (await services.snapshot()).projects.find((p) => p.id === "alias")?.outcomes?.[requestId],
    ).toMatchObject(expected);
  } finally {
    disposeHostReadServices(services);
  }
});

it("binds deferred writes to the logical Host project and the worktree behind a GUI alias", async () => {
  const wire = transport(observation, undefined, {
    projects: [
      project,
      {
        ...project,
        projectId: "checkout",
        logicalProjectId: project.projectId,
        alias: undefined,
        workspace: "/checkout",
        state: "stopped",
        serviceGeneration: undefined,
        summaries: { ...project.summaries, items: [{ ...project.summaries.items[0], id: "cold" }] },
      },
    ],
    navigation: [navigation],
  });
  const services = createHostReadServices(
    undefined,
    options(async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        identity: {
          ...base.identity,
          deferredSendV1: true,
          writeMethods: ["session.sendDeferred", "command.read", "command.cancel"],
        },
        transport: { ...base.transport, write: vi.fn() },
      };
    }),
  );
  try {
    await until(services);
    expect(services.writes?.deferred?.("alias", "cold")).toMatchObject({
      projectId: "canonical",
      executionProjectId: "checkout",
    });
    expect(services.writes?.deferred?.("alias", "missing")).toBeUndefined();
  } finally {
    disposeHostReadServices(services);
  }
});

it("projects execution read failures onto the logical project without changing their generation", async () => {
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  const execution = {
    ...project,
    projectId: "execution",
    alias: undefined,
    logicalProjectId: project.projectId,
    workspace: "/worktree",
    serviceGeneration: "execution-gen",
    summaries: {
      ...project.summaries,
      items: [{ ...project.summaries.items[0], id: "worktree-thread" }],
    },
  };
  const wire = transport(observation, undefined, {
    projects: [project, execution],
    navigation: [navigation],
  });
  const services = createHostReadServices(
    undefined,
    options(async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        transport: {
          ...base.transport,
          async request(method, params, context) {
            if (method === "session.open") throw Error("execution history unavailable");
            return base.transport.request(method, params, context);
          },
        },
      };
    }),
  );
  try {
    await until(services);
    await expect(
      services.reads!.selectSession({ projectId: "alias", threadId: "worktree-thread" }),
    ).rejects.toThrow("execution history unavailable");
    const snapshot = await services.snapshot();
    expect(snapshot.projects).toHaveLength(1);
    expect(snapshot.projects[0].observationErrors["worktree-thread"]).toMatchObject({
      message: "execution history unavailable",
      connectionGeneration: "execution-gen",
    });
    expect(snapshot.projects[0].observationErrors.thread).toBeUndefined();
  } finally {
    page.dispatchEvent(new Event("pagehide"));
    vi.unstubAllGlobals();
  }
});
describe("Host renderer read authority", () => {
  it("only prewarms after Main verifies the Host serving this read connection", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    let onState: ((snapshot: Snapshot) => void) | undefined;
    const desktop: PlatformServices = {
      snapshot: async () => ({ projects: [] }),
      onState(listener: (snapshot: Snapshot) => void) {
        onState = listener;
        return () => {};
      },
      chooseProject: async () => null,
      command: async () => {
        throw new Error("Native write invoked");
      },
      theme: async () => ({ dark: true, id: "dark" }),
      onTheme: () => () => {},
      preview: async () => ({}),
    };
    const services = createHostReadServices(desktop, options(transport(observation).factory));
    try {
      await until(services);
      expect(services.reads?.canPrewarm?.()).toBe(false);
      onState?.({
        projects: [],
        verifiedDesktopHost: { hostId: connection.hostId, generation: "old" },
      });
      expect(services.reads?.canPrewarm?.()).toBe(false);
      onState?.({
        projects: [],
        verifiedDesktopHost: { hostId: connection.hostId, generation: connection.hostGeneration },
      });
      expect(services.reads?.canPrewarm?.()).toBe(true);
    } finally {
      page.dispatchEvent(new Event("pagehide"));
      vi.unstubAllGlobals();
    }
  });

  it.each([
    false,
    true,
    "leave",
    "pending",
    "blocked",
    "blocked-old",
    "desktop",
    "desktop-leave",
    "desktop-unavailable",
  ] as const)(
    "activates a persisted conversation on submit with concurrent shell refresh=%s",
    async (backgroundRefresh) => {
      const page = new EventTarget();
      vi.stubGlobal("window", page);
      let phase = "stopped";
      let persistedReads = 0;
      const observedStates: string[] = [];
      const events: string[] = [];
      const wire = transport({
        ...observation,
        thread: { ...observation.thread, desktop: { configuration: { revision: 9 } } },
      });
      const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
        const base = await wire.factory(lifecycle);
        return {
          ...base,
          identity: {
            ...base.identity,
            persistedHistory: true,
            writeMethods: ["project.activate", "session.send"],
          },
          transport: {
            ...base.transport,
            async request(method, params, context) {
              if (method === "shell.subscribe") {
                observedStates.push(phase);
                return {
                  ...identity,
                  subscriptionId: "shell",
                  snapshot: {
                    projects: [
                      {
                        ...project,
                        state: phase,
                        serviceGeneration: phase === "ready" ? "core-gen" : undefined,
                      },
                    ],
                    navigation: [navigation],
                  },
                };
              }
              if (method === "session.openPersisted") {
                persistedReads++;
                if (phase !== "stopped")
                  throw Object.assign(Error("history busy during activation"), {
                    code: "RESOURCE_BUSY",
                  });
                return {
                  ...identity,
                  ...context,
                  serviceGeneration: "old-gen",
                  threadId: params.threadId,
                  snapshot: {
                    ...observation,
                    thread: { ...observation.thread, desktop: { configuration: { revision: 7 } } },
                  },
                  access: { kind: "persisted", readOnly: true, snapshotId: "saved" },
                };
              }
              if (method === "session.open") {
                events.push("live-read");
                expect(phase).toBe("ready");
              }
              return base.transport.request(method, params, context);
            },
            async write(method, params, _context, commandId) {
              if (method === "project.activate") {
                events.push(method);
                expect(params).toEqual({});
                if (backgroundRefresh === "blocked" || backgroundRefresh === "blocked-old")
                  return {
                    projectId: "canonical",
                    state: "blocked",
                    reason: "activationIncomplete",
                    ...(backgroundRefresh === "blocked"
                      ? { error: { code: "storageLocked" } }
                      : {}),
                  };
                if (backgroundRefresh === "pending")
                  return {
                    projectId: "canonical",
                    state: "pending",
                    activationId: "original-activation",
                  };
                if (backgroundRefresh === true) {
                  phase = "starting";
                  wire.send({
                    ...identity,
                    subscriptionId: "shell",
                    event: "shell.invalidated",
                    sequence: 1,
                  });
                  await vi.waitFor(() => expect(observedStates.at(-1)).toBe("starting"));
                  expect(persistedReads).toBe(1);
                  phase = "ready";
                  wire.send({
                    ...identity,
                    subscriptionId: "shell",
                    event: "shell.invalidated",
                    sequence: 1,
                  });
                  await vi.waitFor(async () =>
                    expect(
                      (await services.snapshot()).projects[0].state.threads.thread
                        ?.persistedHistory,
                    ).not.toBe(true),
                  );
                } else phase = "ready";
                if (backgroundRefresh === "leave") await services.reads!.selectSession(null);
                return { projectId: "canonical", state: "ready", serviceGeneration: "core-gen" };
              }
              events.push(method);
              expect(phase).toBe("ready");
              expect(params).toMatchObject({ expectedConfigRevision: 9 });
              return {
                admissionState: "accepted",
                commandId,
                method,
                target: { threadId: "thread" },
                nativeRequestId: commandId,
              };
            },
          },
        };
      };
      let desktopState: Snapshot = { projects: [], connection: { state: "connecting" } };
      const desktopListeners = new Set<(value: Snapshot) => void>();
      const desktop: PlatformServices = {
        snapshot: async () => desktopState,
        onState: (listener) => {
          desktopListeners.add(listener);
          return () => desktopListeners.delete(listener);
        },
        chooseProject: async () => null,
        command: async () => {
          throw new Error("Native write invoked");
        },
        theme: async () => ({ dark: true, id: "dark" }),
        onTheme: () => () => {},
        preview: async () => {
          throw new Error("Native preview invoked");
        },
      };
      const waitsForDesktop =
        typeof backgroundRefresh === "string" && backgroundRefresh.startsWith("desktop");
      const services = createHostReadServices(
        waitsForDesktop ? desktop : undefined,
        options(factory),
      );
      try {
        if (waitsForDesktop) {
          // Host 已能读取历史，但桌面握手仍未完成，不能先等整个连接就绪。
          await vi.waitFor(async () => {
            const snapshot = await services.snapshot();
            expect(snapshot.projects).toHaveLength(1);
            expect(snapshot.connection?.state).toBe("connecting");
          });
        } else await until(services);
        await services.reads!.selectSession({
          projectId: "alias",
          threadId: "thread",
          persisted: true,
        });
        expect(events).toEqual([]);
        const submitted = services.writes!.route("send", {
          projectId: "alias",
          threadId: "thread",
          text: "continue",
          requestId: crypto.randomUUID(),
        });
        if (waitsForDesktop) {
          await vi.waitFor(() => expect(desktopListeners.size).toBe(2));
          expect(events).toEqual([]);
          if (backgroundRefresh === "desktop-leave") await services.reads!.selectSession(null);
          desktopState = {
            projects: [],
            verifiedDesktopHost: {
              hostId: connection.hostId,
              generation: connection.hostGeneration,
            },
            connection: {
              state: backgroundRefresh === "desktop-unavailable" ? "unavailable" : "ready",
            },
          };
          for (const listener of desktopListeners) listener(desktopState);
          expect((await services.snapshot()).connection?.state).toBe(
            desktopState.connection?.state,
          );
          if (backgroundRefresh !== "desktop") {
            await expect(submitted).rejects.toMatchObject({
              code:
                backgroundRefresh === "desktop-leave" ? "STALE_CONNECTION" : "DESKTOP_UNAVAILABLE",
            });
            expect(events).toEqual([]);
            expect(desktopListeners.size).toBe(1);
            return;
          }
        }
        if (backgroundRefresh === "blocked" || backgroundRefresh === "blocked-old") {
          await expect(submitted).rejects.toMatchObject({
            code: "ACTIVATION_BLOCKED",
            causeCode: backgroundRefresh === "blocked" ? "storageLocked" : undefined,
            message:
              backgroundRefresh === "blocked"
                ? "暂时无法读取本地凭据。请检查凭据存储是否可访问后重试。"
                : "项目暂时无法启动，草稿已保留。",
          });
          expect(events).toEqual(["project.activate"]);
          return;
        }
        if (backgroundRefresh === "pending") {
          const error = await submitted.catch((error: unknown) => error);
          expect(error).toMatchObject({
            code: "ACTIVATION_PENDING",
            activationId: "original-activation",
          });
          expect(error).not.toHaveProperty("submissionUnknown");
          expect(events).toEqual(["project.activate"]);
          return;
        }
        if (backgroundRefresh === "leave") {
          await expect(submitted).rejects.toMatchObject({ code: "STALE_CONNECTION" });
          expect(events).toEqual(["project.activate"]);
          return;
        }
        await submitted;
        expect(events).toEqual(["project.activate", "live-read", "session.send"]);
      } finally {
        page.dispatchEvent(new Event("pagehide"));
        vi.unstubAllGlobals();
      }
    },
  );
  it("routes remote silent connect prewarm through project.activate without desktop.command and wakes stopping sessions on send", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    let phase: ShellProject["state"] = "stopped";
    let blockedExplicitStop = false;
    const events: string[] = [];
    const liveObservation = {
      ...observation,
      thread: { ...observation.thread, desktop: { configuration: { revision: 9 } } },
    };
    const wire = transport(liveObservation);
    const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        identity: {
          ...base.identity,
          persistedHistory: true,
          writeMethods: ["project.activate", "session.send"],
        },
        transport: {
          ...base.transport,
          async request(method, params, context) {
            if (method === "shell.subscribe")
              return {
                ...identity,
                subscriptionId: "shell",
                snapshot: {
                  projects: [
                    {
                      ...project,
                      state: phase,
                      serviceGeneration: phase === "ready" ? "core-gen" : undefined,
                    },
                  ],
                  navigation: [navigation],
                },
              };
            if (method === "session.open") {
              events.push("live-read");
              return base.transport.request(method, params, context);
            }
            return base.transport.request(method, params, context);
          },
          async write(method, _params, _context, commandId) {
            events.push(method);
            if (method === "project.activate") {
              if (blockedExplicitStop)
                return { projectId: "canonical", state: "blocked", reason: "explicitlyStopped" };
              phase = "ready";
              return { projectId: "canonical", state: "ready", serviceGeneration: "core-gen" };
            }
            return {
              admissionState: "accepted",
              commandId,
              method,
              target: { threadId: "thread" },
              nativeRequestId: commandId,
            };
          },
        },
      };
    };
    const services = createHostReadServices(undefined, options(factory));
    try {
      await until(services);
      // 显式停止时，远端 connect 预热仍被 Host 拒绝。
      blockedExplicitStop = true;
      await expect(services.writes!.route("connect", { projectId: "alias" })).rejects.toMatchObject(
        {
          code: "ACTIVATION_BLOCKED",
        },
      );
      // 空闲休眠时，远端静默 connect 通过 project.activate 唤醒并刷新 shell。
      blockedExplicitStop = false;
      const connected = await services.writes!.route("connect", { projectId: "alias" });
      expect(connected?.routed).toBe(true);
      expect((await services.snapshot()).projects[0].state.connected).toBe(true);

      // 打开实时会话后进入 stopping（尚未切到 persistedHistory），直接发送仍按需激活。
      await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
      events.length = 0;
      phase = "stopping";
      wire.send({
        ...identity,
        subscriptionId: "shell",
        event: "shell.invalidated",
        sequence: 1,
      });
      await vi.waitFor(async () =>
        expect((await services.snapshot()).projects[0].state.hostState).toBe("stopping"),
      );
      await services.writes!.route("send", {
        projectId: "alias",
        threadId: "thread",
        text: "wake during stopping",
        requestId: crypto.randomUUID(),
      });
      expect(events).toEqual(["project.activate", "live-read", "session.send"]);
    } finally {
      page.dispatchEvent(new Event("pagehide"));
      vi.unstubAllGlobals();
    }
  });
  it.each([
    {
      name: "fork",
      params: {
        projectId: "alias",
        sourceThreadId: "thread",
        anchor: { turnId: "latest-turn", boundary: "after" },
      },
      shouldActivate: true,
    },
    {
      name: "editMessage",
      params: {
        projectId: "alias",
        threadId: "thread",
        text: "edited",
        requestId: crypto.randomUUID(),
      },
      shouldActivate: true,
    },
    {
      name: "side",
      params: {
        operation: "create",
        projectId: "alias",
        sourceThreadId: "thread",
        requestId: crypto.randomUUID(),
      },
      shouldActivate: true,
    },
    {
      name: "side",
      params: { operation: "closeOwned" },
      shouldActivate: false,
    },
  ])(
    "routes persisted wake for $name (shouldActivate=$shouldActivate)",
    async ({ name, params, shouldActivate }) => {
      const page = new EventTarget();
      vi.stubGlobal("window", page);
      let phase = "stopped";
      const events: string[] = [];
      const wire = transport(observation);
      const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
        const base = await wire.factory(lifecycle);
        return {
          ...base,
          identity: {
            ...base.identity,
            persistedHistory: true,
            writeMethods: ["project.activate", "session.send"],
          },
          transport: {
            ...base.transport,
            async request(method, reqParams, context) {
              if (method === "shell.subscribe") {
                return {
                  ...identity,
                  subscriptionId: "shell",
                  snapshot: {
                    projects: [
                      {
                        ...project,
                        state: phase,
                        serviceGeneration: phase === "ready" ? "core-gen" : undefined,
                      },
                    ],
                    navigation: [navigation],
                  },
                };
              }
              if (method === "session.openPersisted") {
                return {
                  ...identity,
                  ...context,
                  serviceGeneration: "old-gen",
                  threadId: reqParams.threadId,
                  snapshot: observation,
                  access: { kind: "persisted", readOnly: true, snapshotId: "saved" },
                };
              }
              if (method === "session.open") events.push("live-read");
              return base.transport.request(method, reqParams, context);
            },
            async write(method) {
              if (method === "project.activate") {
                events.push("project.activate");
                phase = "ready";
                return { projectId: "canonical", state: "ready", serviceGeneration: "core-gen" };
              }
              return { admissionState: "accepted" };
            },
          },
        };
      };
      const services = createHostReadServices(undefined, options(factory));
      try {
        await until(services);
        await services.reads!.selectSession({
          projectId: "alias",
          threadId: "thread",
          persisted: true,
        });
        const result = await services.writes!.route(name, params);
        expect(result).toBeUndefined();
        expect(events).toEqual(shouldActivate ? ["project.activate", "live-read"] : []);
      } finally {
        page.dispatchEvent(new Event("pagehide"));
        vi.unstubAllGlobals();
      }
    },
  );
  it("projects a stopped project's persisted history as read-only without marking it connected", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    const stopped = { ...project, state: "stopped" as const, serviceGeneration: undefined };
    const wire = transport(observation, undefined, {
      projects: [stopped],
      navigation: [navigation],
    });
    const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        identity: { ...base.identity, persistedHistory: true },
        transport: {
          ...base.transport,
          async request(method, params, context) {
            if (method === "session.openPersisted")
              return {
                ...identity,
                ...context,
                serviceGeneration: "old-gen",
                threadId: params.threadId,
                snapshot: observation,
                access: { kind: "persisted", readOnly: true, snapshotId: "snapshot" },
              };
            return base.transport.request(method, params, context);
          },
        },
      };
    };
    const services = createHostReadServices(undefined, options(factory));
    try {
      await until(services);
      await services.reads!.selectSession({
        projectId: "alias",
        threadId: "thread",
        persisted: true,
      });
      const owner = (await services.snapshot()).projects[0];
      expect(owner.state.connected).toBe(false);
      expect(owner.state.threads.thread).toMatchObject({ persistedHistory: true });
    } finally {
      page.dispatchEvent(new Event("pagehide"));
      vi.unstubAllGlobals();
    }
  });
  it("shows migration recovery only for the pending project and clears it after Host publication", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    const blocked = {
      ...project,
      projectId: "blocked",
      alias: { sourceId: "source", projectId: "blocked-alias" },
      workspace: "/blocked",
      state: "legacyPending" as const,
      serviceGeneration: "",
      summaries: { state: "unknown" as const, items: [] },
    };
    const wire = transport(observation, undefined, {
      projects: [project, blocked],
      navigation: [
        {
          ...navigation,
          bindings: [
            ...navigation.bindings,
            { projectId: "blocked", alias: "blocked-alias", projectless: false },
          ],
        },
      ],
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    const notice = (owner: Snapshot["projects"][number]) =>
      renderToStaticMarkup(createElement(ProjectMigrationNotice, { project: owner }));
    try {
      await until(services);
      const before = await services.snapshot();
      const pending = before.projects.find((owner) => owner.id === "blocked-alias")!;
      expect(pending.state.connected).toBe(false);
      expect(notice(pending)).toContain('role="status"');
      expect(notice(before.projects.find((owner) => owner.id === "alias")!)).toBe("");
      wire.send({
        event: "shell.updated",
        ...connection,
        subscriptionId: "shell",
        sequence: 1,
        delta: {
          projects: {
            upsert: [{ ...blocked, state: "ready", serviceGeneration: "published-gen" }],
            remove: [],
          },
          navigation: { upsert: [], remove: [] },
        },
      });
      const restored = (await services.snapshot()).projects.find(
        (owner) => owner.id === "blocked-alias",
      )!;
      expect(restored.state.connected).toBe(true);
      expect(notice(restored)).toBe("");
      expect(wire.requests.map((request) => request.method)).toEqual(["shell.subscribe"]);
    } finally {
      page.dispatchEvent(new Event("pagehide"));
      vi.unstubAllGlobals();
    }
  });

  it("preserves a stopped project's terminal state without opening or waking it", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    const wire = transport(observation, undefined, {
      projects: [{ ...project, state: "stopped", serviceGeneration: "" }],
      navigation: [navigation],
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    try {
      await until(services);
      await services.reads!.selectSession(null);
      const snapshot = await services.snapshot();
      expect(snapshot.projects[0].state.hostState).toBe("stopped");
      expect(snapshot.projects[0].state.connected).toBe(false);
      expect(wire.requests.map((request) => request.method)).toEqual(["shell.subscribe"]);
    } finally {
      page.dispatchEvent(new Event("pagehide"));
      vi.unstubAllGlobals();
    }
  });

  it("retains the execution project's stopped state under a ready logical project", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    const wire = transport(observation, undefined, {
      projects: [
        project,
        {
          ...project,
          projectId: "worktree",
          alias: { sourceId: "source", projectId: "worktree-alias" },
          logicalProjectId: "canonical",
          state: "stopped",
          serviceGeneration: "",
          summaries: {
            state: "fresh",
            items: [{ id: "worktree-thread", name: "Worktree", desktop: { archived: false } }],
          },
        },
      ],
      navigation: [navigation],
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    try {
      await until(services);
      const snapshot = await services.snapshot();
      const logical = snapshot.projects[0];
      expect(logical.state.hostState).toBe("ready");
      expect(
        logical.summaries.find((row: { id: string }) => row.id === "worktree-thread"),
      ).toMatchObject({
        executionConnected: false,
        executionHostState: "stopped",
      });
    } finally {
      page.dispatchEvent(new Event("pagehide"));
      vi.unstubAllGlobals();
    }
  });
  it.each([false, true])(
    "advertises domain grants independently of native and session mutations: %s",
    async (permitted) => {
      const page = new EventTarget();
      vi.stubGlobal("window", page);
      const wire = transport();
      const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
        const connected = await wire.factory(lifecycle);
        return {
          ...connected,
          transport: {
            ...connected.transport,
            write: async () => {
              throw new Error("Unexpected mutation");
            },
          },
          identity: {
            ...connected.identity,
            writeMethods: permitted
              ? [
                  "library.command",
                  "tasks.read",
                  "manage.command",
                  "providers.read",
                  "bots.read",
                  "bots.command",
                ]
              : [],
            writeLimits: {},
          },
        };
      };
      const services = createHostReadServices(undefined, {
        ...options(factory),
        events: page as Window,
      });
      try {
        await until(services);
        expect(services.capabilities).toEqual({
          library: permitted,
          taskCatalog: permitted,
          taskManage: permitted,
          bots: permitted,
          settings: permitted ? ["providers"] : [],
          mutations: false,
          conversationSubmit: false,
          conversationCreate: false,
          native: false,
        });
      } finally {
        page.dispatchEvent(new Event("pagehide"));
        vi.unstubAllGlobals();
      }
    },
  );

  it("keeps model and profile consumers usable before desktop catalogs arrive", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    const wire = transport();
    const services = createHostReadServices(undefined, options(wire.factory));
    try {
      await until(services);
      const snapshot = await services.snapshot();
      const projected = snapshot.projects.find((item) => item.id === "alias");
      if (!projected) throw new Error("Host shell did not publish its project");
      const selection = draftModelSelection(projected, undefined, null, {});
      expect(selection.effectiveModel).toBe("");
      expect(
        draftModelOptions(projected, selection.effectiveModel, selection.currentModel),
      ).toEqual([]);
      expect(resolveDraftProfile(projected, '{"id":"historical","revision":"1"}')).toBeUndefined();
    } finally {
      page.dispatchEvent(new Event("pagehide"));
      vi.unstubAllGlobals();
    }
  });

  it("reconnects after a persisted page returns without permanently closing its read owner", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    const source = transport();
    const services = createHostReadServices(undefined, {
      ...options(source.factory),
      events: page as Window,
    });
    const transition = (name: string, persisted: boolean) => {
      const event = new Event(name);
      Object.defineProperty(event, "persisted", { value: persisted });
      page.dispatchEvent(event);
    };
    try {
      await until(services);
      const before = source.requests.filter(
        (request) => request.method === "shell.subscribe",
      ).length;
      transition("pagehide", true);
      transition("pageshow", true);
      await until(services);
      expect(source.requests.filter((request) => request.method === "shell.subscribe").length).toBe(
        before + 1,
      );
    } finally {
      transition("pagehide", false);
      vi.unstubAllGlobals();
    }
  });

  it("keeps an unchanged native reading window and cursor for a stale revisit", async () => {
    const wire = transport(observation, (params) => ({
      snapshotId: "history",
      complete: false,
      nextCursor: params.cursor === "native-older" ? "retained-next" : "following-next",
      data: [entry],
    }));
    let release: (() => void) | undefined;
    let deferOpen = false;
    const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
      const connection = await wire.factory(lifecycle);
      return {
        ...connection,
        transport: {
          ...connection.transport,
          async request(method, params, context) {
            if (method === "session.open" && deferOpen)
              await new Promise<void>((resolve) => {
                release = resolve;
              });
            return connection.transport.request(method, params, context);
          },
        },
      };
    };
    const services = createHostReadServices(undefined, options(factory));
    await until(services);
    const target = { projectId: "alias", threadId: "thread" };
    await services.reads!.selectSession(target);
    await services.reads!.loadOlder();
    await services.reads!.selectSession(null);
    deferOpen = true;
    const revisit = services.reads!.selectSession(target);
    const stale = (await services.snapshot()).projects[0].state.threads.thread;
    expect(stale.turns[0].items[0].id).toBe("original-item");
    expect(stale.displayHistory.freshness).toBe("stale");
    await expect(services.reads!.loadOlder()).rejects.toThrow("unavailable");
    release!();
    await revisit;
    await services.reads!.loadOlder();
    expect(
      wire.requests
        .filter((request) => request.method === "session.history")
        .map((request) => request.params.cursor),
    ).toEqual(["native-older", "retained-next"]);
  });

  it("expires left-session pages and never reuses a changed native window cursor", async () => {
    const wire = transport(observation, () => ({
      snapshotId: "history",
      complete: false,
      nextCursor: "retained-next",
      data: [entry],
    }));
    const services = createHostReadServices(undefined, options(wire.factory));
    await until(services);
    const target = { projectId: "alias", threadId: "thread" };
    await services.reads!.selectSession(target);
    await services.reads!.loadOlder();
    await services.reads!.selectSession(null);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 3 * 60 * 1000 + 1);
    try {
      await services.reads!.selectSession(target);
      const thread = (await services.snapshot()).projects[0].state.threads.thread;
      expect(thread.turns).toHaveLength(1);
      await services.reads!.loadOlder();
      expect(
        wire.requests.filter((request) => request.method === "session.history").at(-1)?.params
          .cursor,
      ).toBe("native-older");
    } finally {
      clock.mockRestore();
    }
    wire.send({
      ...identity,
      event: "session.updated",
      sequence: 1,
      patch: {
        head: {
          ...observation,
          history: { snapshotId: "replacement", nextCursor: "replacement-older", complete: false },
        },
        turns: [],
      },
    });
    const changed = (await services.snapshot()).projects[0].state.threads.thread;
    expect(changed.turns).toHaveLength(1);
    expect(changed.displayHistory.pageTopology).toEqual([]);
    await expect(services.reads!.loadOlder()).rejects.toThrow("snapshot changed");
    expect(
      wire.requests.filter((request) => request.method === "session.history").at(-1)?.params.cursor,
    ).toBe("replacement-older");
  });

  it("bounds resident pages around native cursors while preserving pinned reading anchors and gap recovery", async () => {
    const pageEntry = (index: number) => ({
      ...entry,
      sourceTurnId: `turn-${index}`,
      sourceItemId: `item-${index}`,
      turn: { id: `turn-${index}`, status: "completed" },
      item: { id: `item-${index}`, type: "agentMessage", text: `body-${index}` },
    });
    const native = { ...observation, history: { ...observation.history, nextCursor: "page-1" } };
    const wire = transport(native, (params) => {
      const index = Number(String(params.cursor).split("-").at(-1));
      return {
        snapshotId: "history",
        complete: index === 40,
        nextCursor: index === 40 ? null : `page-${index + 1}`,
        data: [pageEntry(index)],
      };
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    await until(services);
    const reads = services.reads!;
    await reads.selectSession({ projectId: "alias", threadId: "thread" });
    await reads.loadOlder();
    const getThread = async () => (await services.snapshot()).projects[0].state.threads.thread;
    const initial = await getThread();
    const generation = initial.displayHistory.viewGeneration;
    let history!: ReturnType<typeof useConversationHistory>;
    const action: Action = async () => {
      throw new Error("Native command must not run for Host history");
    };
    function ReadingView() {
      history = useConversationHistory("alias", initial, action);
      return null;
    }
    renderToStaticMarkup(
      createElement(PlatformReadProvider, { reads, children: createElement(ReadingView) }),
    );
    await reads.acquire("viewport", generation);
    await reads.retain("viewport", 1, { turnId: "turn-1", itemId: "item-1" }, generation);
    for (let index = 1; index < 36; ++index) await reads.loadOlder();
    const thread = await getThread();
    const ids = thread.turns.flatMap((turn: { items: { id: string }[] }) =>
      turn.items.map((item) => item.id),
    );
    expect(ids).toHaveLength(17);
    expect(ids).toContain("item-1");
    expect(ids).toContain("item-36");
    expect(ids).toContain("latest-item");
    expect(ids).not.toContain("item-2");
    expect(thread.displayHistory.gaps).toHaveLength(1);
    const gap = thread.displayHistory.gaps[0];
    expect(await history.load(undefined, gap.id)).toBe(true);
    expect(
      wire.requests.filter((request) => request.method === "session.history").at(-1)?.params.cursor,
    ).toBe("page-21");
    expect(
      (await getThread()).turns
        .flatMap((turn: { items: { id: string }[] }) => turn.items)
        .map((item: { id: string }) => item.id),
    ).toContain("item-21");
    expect(
      await history.ensure(1, { turnId: "turn-2", itemId: "item-2", blockIndex: null, offset: 0 }),
    ).toBe("ready");
    expect(
      wire.requests.filter((request) => request.method === "session.history").at(-1)?.params.cursor,
    ).toBe("page-2");
    const recovered = (await getThread()).turns
      .flatMap((turn: { items: { id: string }[] }) => turn.items)
      .map((item: { id: string }) => item.id);
    expect(recovered).toHaveLength(17);
    expect(recovered).toContain("item-1");
    expect(recovered).toContain("item-2");
    expect(
      await history.ensure(0, { turnId: "turn-3", itemId: "item-3", blockIndex: null, offset: 0 }),
    ).toBe("cancelled");
    expect(
      wire.requests.every((request) =>
        ["shell.subscribe", "session.open", "session.history"].includes(request.method),
      ),
    ).toBe(true);
  });

  it("discards an old own page after the same subscription receives a replacement native window", async () => {
    const wire = transport();
    let release: (() => void) | undefined;
    const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
      const connection = await wire.factory(lifecycle);
      return {
        ...connection,
        transport: {
          ...connection.transport,
          async request(method, params, context) {
            if (method === "session.history")
              await new Promise<void>((resolve) => {
                release = resolve;
              });
            return connection.transport.request(method, params, context);
          },
        },
      };
    };
    const services = createHostReadServices(undefined, options(factory));
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    const pending = services.reads!.loadOlder();
    const rejection = expect(pending).rejects.toThrow("cancelled");
    await Promise.resolve();
    wire.send({
      ...identity,
      event: "session.updated",
      sequence: 1,
      patch: {
        head: {
          ...observation,
          history: { snapshotId: "replacement", nextCursor: "new-cursor", complete: false },
        },
        turns: [],
      },
    });
    release!();
    await rejection;
    const thread = (await services.snapshot()).projects[0].state.threads.thread;
    expect(thread.turns).toHaveLength(1);
    expect(thread.turns[0].items[0].id).toBe("latest-item");
    expect(thread.displayHistory.pageTopology).toEqual([]);
  });

  it("refuses a seventeenth pinned page without moving the authoritative cursor", async () => {
    const wire = transport(observation, (params) => {
      const index = params.cursor === "native-older" ? 1 : Number(params.cursor);
      return {
        snapshotId: "history",
        complete: false,
        nextCursor: String(index + 1),
        data: [
          {
            ...entry,
            sourceTurnId: `turn-${index}`,
            sourceItemId: `item-${index}`,
            turn: { id: `turn-${index}`, status: "completed" },
            item: { id: `item-${index}`, type: "agentMessage", text: "body" },
          },
        ],
      };
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    await until(services);
    const reads = services.reads!;
    await reads.selectSession({ projectId: "alias", threadId: "thread" });
    const generation = (await services.snapshot()).projects[0].state.threads.thread.displayHistory
      .viewGeneration;
    for (let index = 1; index <= 16; ++index) {
      await reads.loadOlder();
      await reads.retain(
        `reader-${index}`,
        1,
        { turnId: `turn-${index}`, itemId: `item-${index}` },
        generation,
      );
    }
    const before = (await services.snapshot()).projects[0].state.threads.thread;
    await expect(reads.loadOlder()).rejects.toThrow("pinned");
    const refused = (await services.snapshot()).projects[0].state.threads.thread;
    expect(refused.turns).toEqual(before.turns);
    expect(refused.displayHistory.pageTopology).toEqual(before.displayHistory.pageTopology);
    await reads.release("reader-1", generation);
    await reads.loadOlder();
    expect(
      wire.requests
        .filter((request) => request.method === "session.history")
        .slice(-2)
        .map((request) => request.params.cursor),
    ).toEqual(["17", "17"]);
    expect((await services.snapshot()).projects[0].state.threads.thread.turns).toHaveLength(17);
  });

  it("bounds topology descriptions and scans unknown gaps to recover a native anchor", async () => {
    const itemId = (page: number, item: number) => `${page}-${item}-${"native-source-".repeat(5)}`;
    const native = { ...observation, history: { ...observation.history, nextCursor: "1" } };
    const wire = transport(native, (params) => {
      const page = Number(params.cursor);
      return {
        snapshotId: "history",
        complete: false,
        nextCursor: String(page + 1),
        data: Array.from({ length: 100 }, (_, index) => ({
          ...entry,
          sourceTurnId: `turn-${page}`,
          sourceItemId: itemId(page, index),
          turn: { id: `turn-${page}`, status: "completed" },
          item: { id: itemId(page, index), type: "agentMessage", text: "body" },
        })),
      };
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    await until(services);
    const reads = services.reads!;
    await reads.selectSession({ projectId: "alias", threadId: "thread" });
    const generation = (await services.snapshot()).projects[0].state.threads.thread.displayHistory
      .viewGeneration;
    await reads.loadOlder();
    await reads.retain("pin", 1, { turnId: "turn-1", itemId: itemId(1, 0) }, generation);
    for (let index = 1; index < 40; ++index) await reads.loadOlder();
    const thread = (await services.snapshot()).projects[0].state.threads.thread;
    expect(thread.turns.flatMap((turn: { items: unknown[] }) => turn.items)).toHaveLength(1601);
    expect(
      new TextEncoder().encode(JSON.stringify(thread.displayHistory.pageTopology)).length,
    ).toBeLessThanOrEqual(64 * 1024);
    expect(
      thread.displayHistory.gaps.some((gap: { topologyKnown: boolean }) => !gap.topologyKnown),
    ).toBe(true);
    expect(
      await reads.ensureAnchor(
        "restore",
        1,
        { turnId: "turn-20", itemId: itemId(20, 0) },
        generation,
      ),
    ).toBe("ready");
    const restored = (await services.snapshot()).projects[0].state.threads.thread;
    expect(
      restored.turns.find((turn: { id: string }) => turn.id === "turn-20").items[0].historySource
        .itemId,
    ).toBe(itemId(20, 0));
    expect(restored.turns.find((turn: { id: string }) => turn.id === "turn-1").items[0].id).toBe(
      itemId(1, 0),
    );
    expect(
      restored.turns.flatMap((turn: { items: unknown[] }) => turn.items).length,
    ).toBeLessThanOrEqual(1601);
  });

  it("retains all scanned history pages within budget during ensureAnchor without creating a gap", async () => {
    const pageEntry = (index: number) => ({
      ...entry,
      sourceTurnId: `turn-${index}`,
      sourceItemId: `item-${index}`,
      turn: { id: `turn-${index}`, status: "completed" },
      item: { id: `item-${index}`, type: "agentMessage", text: `body ${index}` },
    });
    const native = { ...observation, history: { ...observation.history, nextCursor: "page-1" } };
    const wire = transport(native, (params) => {
      const index = Number(String(params.cursor).split("-").at(-1));
      return {
        snapshotId: "history",
        complete: index === 7,
        nextCursor: index === 7 ? null : `page-${index + 1}`,
        data: [pageEntry(index)],
      };
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    await until(services);
    const reads = services.reads!;
    await reads.selectSession({ projectId: "alias", threadId: "thread" });
    const generation = (await services.snapshot()).projects[0].state.threads.thread.displayHistory
      .viewGeneration;
    expect(
      await reads.ensureAnchor("restore", 1, { turnId: "turn-6", itemId: "item-6" }, generation),
    ).toBe("ready");
    const restored = (await services.snapshot()).projects[0].state.threads.thread;
    expect(restored.displayHistory.gaps).toEqual([]);
    const ids = restored.turns.flatMap((turn: { items: { id: string }[] }) =>
      turn.items.map((item) => item.id),
    );
    for (let index = 1; index <= 6; ++index) expect(ids).toContain(`item-${index}`);
    expect(ids).toContain("latest-item");
  });

  it("preserves loaded history and viewGeneration across in-progress tool completions and sliding tail windows", async () => {
    const turnId = "long-turn";
    const turnHead = { id: turnId, status: "inProgress" };
    const mkEntry = (id: string, text: string) => ({
      ...entry,
      sourceTurnId: turnId,
      sourceItemId: id,
      sourceTurnStatus: "inProgress",
      turn: turnHead,
      item: { id, type: "agentMessage", text },
    });
    const initialObs = {
      thread: {
        id: "thread",
        turns: [
          {
            ...turnHead,
            items: [
              { id: "fs-create", type: "agentMessage", text: "big create" },
              { id: "late-1", type: "agentMessage", text: "spotted error" },
              { id: "edit-fail", type: "agentMessage", text: "edit failed" },
            ],
          },
        ],
      },
      history: { snapshotId: "snap-1", nextCursor: "snap-1:p1", complete: false },
    };
    const wire = transport(initialObs, (params) => {
      const [snap, tag] = String(params.cursor).split(":");
      if (tag === "p1") {
        return {
          snapshotId: snap,
          complete: false,
          nextCursor: `${snap}:p2`,
          data: [mkEntry("mid-1", "wiring ready"), mkEntry("mid-2", "batch verified")],
        };
      }
      if (tag === "p2") {
        return {
          snapshotId: snap,
          complete: false,
          nextCursor: `${snap}:p3`,
          data: [mkEntry("u0", "user prompt"), mkEntry("plan-1", "plan update")],
        };
      }
      return {
        snapshotId: snap,
        complete: true,
        nextCursor: null,
        data: [mkEntry("origin-0", "earliest")],
      };
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    try {
      await until(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      await reads.loadOlder();
      await reads.loadOlder();
      const getThread = async () => (await services.snapshot()).projects[0].state.threads.thread;
      const before = await getThread();
      const generation = before.displayHistory.viewGeneration;
      await reads.acquire("viewport", generation);
      await reads.retain("viewport", 1, { turnId, itemId: "u0" }, generation);
      const historyCountBefore = wire.requests.filter((r) => r.method === "session.history").length;

      wire.send({
        ...identity,
        event: "session.updated",
        sequence: 1,
        patch: {
          head: {
            ...initialObs,
            history: { snapshotId: "snap-2", nextCursor: "snap-2:p1", complete: false },
          },
          turns: [
            {
              id: turnId,
              head: turnHead,
              order: ["fs-create", "late-1", "edit-fail", "late-2"],
              items: [
                { id: "late-2", value: { id: "late-2", type: "agentMessage", text: "retry" } },
              ],
            },
          ],
        },
      });
      const afterAppend = await getThread();
      expect(afterAppend.displayHistory.viewGeneration).toBe(generation);
      expect(afterAppend.displayHistory.gaps).toEqual([]);
      expect(afterAppend.turns[0].items.map((item: { id: string }) => item.id)).toEqual([
        "u0",
        "plan-1",
        "mid-1",
        "mid-2",
        "fs-create",
        "late-1",
        "edit-fail",
        "late-2",
      ]);
      expect(await reads.ensureAnchor("viewport", 2, { turnId, itemId: "u0" }, generation)).toBe(
        "ready",
      );
      expect(wire.requests.filter((r) => r.method === "session.history").length).toBe(
        historyCountBefore,
      );

      wire.send({
        ...identity,
        event: "session.updated",
        sequence: 2,
        patch: {
          head: {
            ...initialObs,
            history: { snapshotId: "snap-3", nextCursor: "snap-3:p1", complete: false },
          },
          turns: [
            {
              id: turnId,
              head: turnHead,
              order: ["edit-fail", "late-2", "late-3"],
              items: [
                { id: "late-3", value: { id: "late-3", type: "agentMessage", text: "fixed" } },
              ],
            },
          ],
        },
      });
      const afterSlide = await getThread();
      expect(afterSlide.displayHistory.viewGeneration).toBe(generation);
      expect(afterSlide.displayHistory.gaps).toEqual([]);
      expect(afterSlide.turns[0].items.map((item: { id: string }) => item.id)).toEqual([
        "u0",
        "plan-1",
        "mid-1",
        "mid-2",
        "fs-create",
        "late-1",
        "edit-fail",
        "late-2",
        "late-3",
      ]);

      await reads.loadOlder(undefined, generation);
      const afterOlder = await getThread();
      expect(afterOlder.displayHistory.complete).toBe(true);
      expect(afterOlder.turns[0].items.map((item: { id: string }) => item.id)).toEqual([
        "origin-0",
        "u0",
        "plan-1",
        "mid-1",
        "mid-2",
        "fs-create",
        "late-1",
        "edit-fail",
        "late-2",
        "late-3",
      ]);
    } finally {
      disposeHostReadServices(services);
    }
  });

  it("retains slid live items within page budget when an in-progress turn crosses the single-page limit", async () => {
    const turnId = "growing-turn";
    const turnHead = { id: turnId, status: "inProgress" };
    const initialObs = {
      thread: {
        id: "thread",
        turns: [
          {
            ...turnHead,
            items: [
              { id: "u0", type: "userMessage", content: [{ type: "text", text: "start" }] },
              { id: "step-1", type: "agentMessage", text: "a".repeat(60 * 1024) },
              { id: "step-2", type: "agentMessage", text: "b".repeat(60 * 1024) },
            ],
          },
        ],
      },
      history: { snapshotId: "snap-0", nextCursor: null, complete: true },
    };
    const wire = transport(initialObs);
    const services = createHostReadServices(undefined, options(wire.factory));
    try {
      await until(services);
      await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
      const getThread = async () => (await services.snapshot()).projects[0].state.threads.thread;
      const generation = (await getThread()).displayHistory.viewGeneration;

      wire.send({
        ...identity,
        event: "session.updated",
        sequence: 1,
        patch: {
          head: {
            ...initialObs,
            history: { snapshotId: "snap-1", nextCursor: "snap-1:older", complete: false },
          },
          turns: [
            {
              id: turnId,
              head: turnHead,
              order: ["step-2", "step-3"],
              items: [
                {
                  id: "step-3",
                  value: { id: "step-3", type: "agentMessage", text: "c".repeat(60 * 1024) },
                },
              ],
            },
          ],
        },
      });
      const crossed = await getThread();
      expect(crossed.displayHistory.viewGeneration).toBe(generation);
      expect(crossed.displayHistory.complete).toBe(true);
      expect(crossed.displayHistory.gaps).toEqual([]);
      expect(crossed.turns[0].items.map((item: { id: string }) => item.id)).toEqual([
        "u0",
        "step-1",
        "step-2",
        "step-3",
      ]);

      for (let step = 4; step <= 23; step += 1) {
        wire.send({
          ...identity,
          event: "session.updated",
          sequence: step - 2,
          patch: {
            head: {
              ...initialObs,
              history: {
                snapshotId: `snap-${step - 2}`,
                nextCursor: `snap-${step - 2}:older`,
                complete: false,
              },
            },
            turns: [
              {
                id: turnId,
                head: turnHead,
                order: [`step-${step - 1}`, `step-${step}`],
                items: [
                  {
                    id: `step-${step}`,
                    value: {
                      id: `step-${step}`,
                      type: "agentMessage",
                      text: "x".repeat(60 * 1024),
                    },
                  },
                ],
              },
            ],
          },
        });
      }
      const bounded = await getThread();
      expect(bounded.displayHistory.viewGeneration).toBe(generation);
      expect(bounded.displayHistory.omitted).toBe(true);
      expect(bounded.displayHistory.gaps.length).toBeGreaterThan(0);
      expect(bounded.turns[0].items.length).toBeLessThan(24);
    } finally {
      disposeHostReadServices(services);
    }
  });

  it("inserts a reloadable gap on a disjoint in-progress jump and resets cleanly on HISTORY_CURSOR_STALE", async () => {
    const turnId = "jump-turn";
    const turnHead = { id: turnId, status: "inProgress" };
    const initialObs = {
      thread: {
        id: "thread",
        turns: [
          {
            ...turnHead,
            items: [
              { id: "live-1", type: "agentMessage", text: "live 1" },
              { id: "live-2", type: "agentMessage", text: "live 2" },
            ],
          },
        ],
      },
      history: { snapshotId: "snap-1", nextCursor: "snap-1:p1", complete: false },
    };
    let staleOnce = false;
    const wire = transport(initialObs, (params) => {
      if (params.cursor === "snap-1:p2" && !staleOnce) {
        staleOnce = true;
        throw Object.assign(new Error("cursor stale"), {
          code: "HISTORY_CURSOR_STALE",
          coreError: { data: { reason: "HISTORY_CURSOR_STALE" } },
        });
      }
      if (params.cursor === "snap-1:p1") {
        return {
          snapshotId: "snap-1",
          complete: false,
          nextCursor: "snap-1:p2",
          data: [
            {
              ...entry,
              sourceTurnId: turnId,
              sourceItemId: "older-1",
              sourceTurnStatus: "inProgress",
              turn: turnHead,
              item: { id: "older-1", type: "agentMessage", text: "older 1" },
            },
          ],
        };
      }
      return {
        snapshotId: "snap-jump",
        complete: true,
        nextCursor: null,
        data: [
          {
            ...entry,
            sourceTurnId: turnId,
            sourceItemId: "missed-1",
            sourceTurnStatus: "inProgress",
            turn: turnHead,
            item: { id: "missed-1", type: "agentMessage", text: "missed 1" },
          },
        ],
      };
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    try {
      await until(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      await reads.loadOlder();
      const getThread = async () => (await services.snapshot()).projects[0].state.threads.thread;
      const generation = (await getThread()).displayHistory.viewGeneration;

      wire.send({
        ...identity,
        event: "session.updated",
        sequence: 1,
        patch: {
          head: {
            ...initialObs,
            history: { snapshotId: "snap-jump", nextCursor: "snap-jump:p1", complete: false },
          },
          turns: [
            {
              id: turnId,
              head: turnHead,
              order: ["live-99"],
              items: [
                { id: "live-99", value: { id: "live-99", type: "agentMessage", text: "huge" } },
              ],
            },
          ],
        },
      });
      const jumped = await getThread();
      expect(jumped.displayHistory.viewGeneration).toBe(generation);
      expect(jumped.turns[0].items.map((item: { id: string }) => item.id)).toEqual([
        "older-1",
        "live-1",
        "live-2",
        "live-99",
      ]);
      expect(jumped.displayHistory.gaps).toHaveLength(1);
      expect(jumped.displayHistory.gaps[0].beforeItemId).toBe("live-99");

      await expect(reads.loadOlder(undefined, generation)).rejects.toThrow();
      const recovered = await getThread();
      expect(recovered.displayHistory.viewGeneration).not.toBe(generation);
      await reads.loadOlder(undefined, recovered.displayHistory.viewGeneration);
      expect((await getThread()).turns[0].items.map((item: { id: string }) => item.id)).toEqual([
        "missed-1",
        "live-99",
      ]);
    } finally {
      disposeHostReadServices(services);
    }
  });

  it("keeps contiguous stale pages between a pinned anchor and live tail during a genuine replacement", async () => {
    const turnId = "turn-1";
    const turnHead = { id: turnId, status: "completed" };
    const mkEntry = (id: string, text: string) => ({
      ...entry,
      sourceTurnId: turnId,
      sourceItemId: id,
      sourceTurnStatus: "completed",
      turn: turnHead,
      item: { id, type: "agentMessage", text },
    });
    const initialObs = {
      thread: {
        id: "thread",
        turns: [{ ...turnHead, items: [{ id: "tail-1", type: "agentMessage", text: "tail" }] }],
      },
      history: { snapshotId: "snap-1", nextCursor: "snap-1:p1", complete: false },
    };
    const wire = transport(initialObs, (params) => {
      const [snap, tag] = String(params.cursor).split(":");
      if (tag === "p1") {
        return {
          snapshotId: snap,
          complete: false,
          nextCursor: `${snap}:p2`,
          data: [mkEntry("mid-1", "middle")],
        };
      }
      return {
        snapshotId: snap,
        complete: true,
        nextCursor: null,
        data: [mkEntry("u0", "top")],
      };
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    try {
      await until(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      await reads.loadOlder();
      await reads.loadOlder();
      const getThread = async () => (await services.snapshot()).projects[0].state.threads.thread;
      const gen1 = (await getThread()).displayHistory.viewGeneration;
      await reads.acquire("viewport", gen1);
      await reads.retain("viewport", 1, { turnId, itemId: "u0" }, gen1);

      wire.send({
        ...identity,
        event: "session.updated",
        sequence: 1,
        patch: {
          head: {
            ...initialObs,
            history: {
              snapshotId: "snap-replacement",
              nextCursor: "snap-replacement:p1",
              complete: false,
            },
          },
          turns: [],
        },
      });
      const replaced = await getThread();
      expect(replaced.displayHistory.viewGeneration).not.toBe(gen1);
      expect(replaced.turns[0].items.map((item: { id: string }) => item.id)).toEqual([
        "u0",
        "mid-1",
        "tail-1",
      ]);
      expect(
        await reads.ensureAnchor(
          "viewport",
          2,
          { turnId, itemId: "u0" },
          replaced.displayHistory.viewGeneration,
        ),
      ).toBe("ready");
      const restored = await getThread();
      expect(restored.displayHistory.restoringItems).toEqual([]);
      expect(restored.turns[0].items.map((item: { id: string }) => item.id)).toEqual([
        "u0",
        "mid-1",
        "tail-1",
      ]);
    } finally {
      disposeHostReadServices(services);
    }
  });

  it("distinguishes in-place active updates from snapshot-only reobservations", async () => {
    const turnId = "live-turn";
    const turnHead = { id: turnId, status: "inProgress" };
    const mkEntry = (id: string, text: string) => ({
      ...entry,
      sourceTurnId: "old-turn",
      sourceItemId: id,
      sourceTurnStatus: "completed",
      turn: { id: "old-turn", status: "completed" },
      item: { id, type: "agentMessage", text },
    });
    const initialObs = {
      thread: {
        id: "thread",
        turns: [
          {
            ...turnHead,
            items: [{ id: "live-1", type: "agentMessage", text: "working" }],
          },
        ],
      },
      history: { snapshotId: "snap-1", nextCursor: "snap-1:p1", complete: false },
    };
    const wire = transport(initialObs, (params) => ({
      snapshotId: String(params.cursor).split(":")[0],
      complete: true,
      nextCursor: null,
      data: [mkEntry("old-1", "older page")],
    }));
    const services = createHostReadServices(undefined, options(wire.factory));
    try {
      await until(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      await reads.loadOlder();
      const getThread = async () => (await services.snapshot()).projects[0].state.threads.thread;
      const gen1 = (await getThread()).displayHistory.viewGeneration;
      await reads.acquire("viewport", gen1);
      await reads.retain("viewport", 1, { turnId: "old-turn", itemId: "old-1" }, gen1);

      // 同一进行中回合的内容原地变化并伴随新 snapshotId：保持 viewGeneration 与已加载旧页。
      wire.send({
        ...identity,
        event: "session.updated",
        sequence: 1,
        patch: {
          head: {
            ...initialObs,
            history: { snapshotId: "snap-2", nextCursor: "snap-2:p1", complete: false },
          },
          turns: [
            {
              id: turnId,
              head: turnHead,
              order: ["live-1"],
              items: [
                { id: "live-1", value: { id: "live-1", type: "agentMessage", text: "updated" } },
              ],
            },
          ],
        },
      });
      const afterInPlaceUpdate = await getThread();
      expect(afterInPlaceUpdate.displayHistory.viewGeneration).toBe(gen1);

      // 回合内容未变、仅 snapshotId 更换：属于重新观察，应轮换 viewGeneration 并通过 stalePages 保留锚定旧页。
      wire.send({
        ...identity,
        event: "session.updated",
        sequence: 2,
        patch: {
          head: {
            ...initialObs,
            history: { snapshotId: "snap-3", nextCursor: "snap-3:p1", complete: false },
          },
          turns: [],
        },
      });
      const afterReobserve = await getThread();
      expect(afterReobserve.displayHistory.viewGeneration).not.toBe(gen1);
      expect(afterReobserve.turns[0].items.map((item: { id: string }) => item.id)).toEqual([
        "old-1",
      ]);
    } finally {
      disposeHostReadServices(services);
    }
  });

  it("rotates viewGeneration and retains pinned u0 on metadata-only active-turn snapshot rotation with equal wire nextCursor", async () => {
    const turnId = "active-turn";
    const turnHead = { id: turnId, status: "inProgress" };
    const mkEntry = (id: string, text: string) => ({
      ...entry,
      sourceTurnId: turnId,
      sourceItemId: id,
      sourceTurnStatus: "inProgress",
      turn: turnHead,
      item: { id, type: "agentMessage", text },
    });
    const initialObs = {
      thread: {
        id: "thread",
        turns: [{ ...turnHead, items: [{ id: "tail-1", type: "agentMessage", text: "live" }] }],
      },
      history: { snapshotId: "snap-1", nextCursor: "page:0", complete: false },
    };
    let currentSnap = "snap-1";
    const wire = transport(initialObs, (params) => {
      if (params.cursor === "page:0") {
        return {
          snapshotId: currentSnap,
          complete: false,
          nextCursor: "page:1",
          data: [mkEntry("mid-1", "middle")],
        };
      }
      return {
        snapshotId: currentSnap,
        complete: true,
        nextCursor: null,
        data: [mkEntry("u0", "top")],
      };
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    try {
      await until(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      await reads.loadOlder();
      await reads.loadOlder();
      const getThread = async () => (await services.snapshot()).projects[0].state.threads.thread;
      const gen1 = (await getThread()).displayHistory.viewGeneration;
      await reads.acquire("viewport", gen1);
      await reads.retain("viewport", 1, { turnId, itemId: "u0" }, gen1);

      currentSnap = "snap-2";
      wire.send({
        ...identity,
        event: "session.updated",
        sequence: 1,
        patch: {
          head: {
            ...initialObs,
            history: { snapshotId: "snap-2", nextCursor: "page:0", complete: false },
          },
          turns: [],
        },
      });
      const replaced = await getThread();
      expect(replaced.displayHistory.viewGeneration).not.toBe(gen1);
      expect(replaced.turns[0].items.map((item: { id: string }) => item.id)).toEqual([
        "u0",
        "mid-1",
        "tail-1",
      ]);
      expect(
        await reads.ensureAnchor(
          "viewport",
          2,
          { turnId, itemId: "u0" },
          replaced.displayHistory.viewGeneration,
        ),
      ).toBe("ready");
    } finally {
      disposeHostReadServices(services);
    }
  });

  it("rotates viewGeneration on metadata-only active-turn snapshot rotation even when wire nextCursor and deferred cursor reissue", async () => {
    const turnId = "active-deferred-turn";
    const turnHead = { id: turnId, status: "inProgress" };
    const mkEntry = (id: string, text: string) => ({
      ...entry,
      sourceTurnId: turnId,
      sourceItemId: id,
      sourceTurnStatus: "inProgress",
      turn: turnHead,
      item: { id, type: "agentMessage", text },
    });
    const deferredItem = (cursor: string, version = "v1") => ({
      id: "deferred-1",
      type: "historyDeferred",
      originalType: "dynamicToolCall",
      cursor,
      version,
      totalBytes: 128,
      preview: { id: "deferred-1", type: "dynamicToolCall", tool: "fs_read", status: "completed" },
    });
    const initialObs = {
      thread: {
        id: "thread",
        turns: [
          {
            ...turnHead,
            items: [
              deferredItem("snap-1:item:deferred-1"),
              { id: "tail-1", type: "agentMessage", text: "live" },
            ],
          },
        ],
      },
      history: { snapshotId: "snap-1", nextCursor: "snap-1:p1", complete: false },
    };
    const wire = transport(initialObs, (params) => {
      const [snap] = String(params.cursor).split(":");
      return {
        snapshotId: snap,
        complete: true,
        nextCursor: null,
        data: [mkEntry("u0", "top")],
      };
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    try {
      await until(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      await reads.loadOlder();
      const getThread = async () => (await services.snapshot()).projects[0].state.threads.thread;
      const gen1 = (await getThread()).displayHistory.viewGeneration;
      await reads.acquire("viewport", gen1);
      await reads.retain("viewport", 1, { turnId, itemId: "u0" }, gen1);

      // 快照换代同时重签了 wire nextCursor 与 historyDeferred.cursor，但语义内容/版本/状态不变：仍必须轮换代际并保留锚定的 u0。
      wire.send({
        ...identity,
        event: "session.updated",
        sequence: 1,
        patch: {
          head: {
            ...initialObs,
            history: { snapshotId: "snap-2", nextCursor: "snap-2:p1", complete: false },
          },
          turns: [
            {
              id: turnId,
              head: turnHead,
              order: ["deferred-1", "tail-1"],
              items: [{ id: "deferred-1", value: deferredItem("snap-2:item:deferred-1", "v1") }],
            },
          ],
        },
      });
      const replaced = await getThread();
      expect(replaced.displayHistory.viewGeneration).not.toBe(gen1);
      expect(replaced.turns[0].items.map((item: { id: string }) => item.id)).toEqual([
        "u0",
        "deferred-1",
        "tail-1",
      ]);

      // 若延迟项实质 version 发生变化，则属于真实内容进展，应保留当前代际。
      const gen2 = replaced.displayHistory.viewGeneration;
      wire.send({
        ...identity,
        event: "session.updated",
        sequence: 2,
        patch: {
          head: {
            ...initialObs,
            history: { snapshotId: "snap-3", nextCursor: "snap-3:p1", complete: false },
          },
          turns: [
            {
              id: turnId,
              head: turnHead,
              order: ["deferred-1", "tail-1"],
              items: [{ id: "deferred-1", value: deferredItem("snap-3:item:deferred-1", "v2") }],
            },
          ],
        },
      });
      const progressed = await getThread();
      expect(progressed.displayHistory.viewGeneration).toBe(gen2);
    } finally {
      disposeHostReadServices(services);
    }
  });

  it("preserves viewGeneration when an active turn receives an in-place body delta alongside a changed snapshotId", async () => {
    const turnId = "active-delta-turn";
    const turnHead = { id: turnId, status: "inProgress" };
    const mkEntry = (id: string, text: string) => ({
      ...entry,
      sourceTurnId: turnId,
      sourceItemId: id,
      sourceTurnStatus: "inProgress",
      turn: turnHead,
      item: { id, type: "agentMessage", text },
    });
    const initialObs = {
      thread: {
        id: "thread",
        turns: [{ ...turnHead, items: [{ id: "tail-1", type: "agentMessage", text: "live" }] }],
      },
      history: { snapshotId: "snap-1", nextCursor: "snap-1:p1", complete: false },
    };
    const wire = transport(initialObs, (params) => {
      const [snap] = String(params.cursor).split(":");
      return {
        snapshotId: snap,
        complete: true,
        nextCursor: null,
        data: [mkEntry("u0", "top")],
      };
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    try {
      await until(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      await reads.loadOlder();
      const getThread = async () => (await services.snapshot()).projects[0].state.threads.thread;
      const gen1 = (await getThread()).displayHistory.viewGeneration;
      const historyCallsBefore = wire.requests.filter((r) => r.method === "session.history").length;

      wire.send({
        ...identity,
        event: "session.updated",
        sequence: 1,
        patch: {
          head: {
            ...initialObs,
            history: { snapshotId: "snap-2", nextCursor: "snap-2:p1", complete: false },
          },
          turns: [
            {
              id: turnId,
              head: turnHead,
              order: ["tail-1"],
              items: [
                {
                  id: "tail-1",
                  value: { id: "tail-1", type: "agentMessage", text: "live + delta" },
                },
              ],
            },
          ],
        },
      });
      const updated = await getThread();
      expect(updated.displayHistory.viewGeneration).toBe(gen1);
      expect(updated.turns[0].items.map((item: { id: string }) => item.id)).toEqual([
        "u0",
        "tail-1",
      ]);
      expect(updated.turns[0].items[1].text).toBe("live + delta");
      expect(wire.requests.filter((r) => r.method === "session.history").length).toBe(
        historyCallsBefore,
      );
    } finally {
      disposeHostReadServices(services);
    }
  });

  it("rotates viewGeneration on real subscription rebind independently of same-subscription metadata classification", async () => {
    const turnId = "rebind-turn";
    const turnHead = { id: turnId, status: "inProgress" };
    let openCount = 0;
    let currentObs = {
      thread: {
        id: "thread",
        turns: [{ ...turnHead, items: [{ id: "tail-1", type: "agentMessage", text: "live" }] }],
      },
      history: { snapshotId: "snap-1", nextCursor: "snap-1:p1", complete: false },
    };
    const wire = transport(currentObs);
    const services = createHostReadServices(
      undefined,
      options(async (lifecycle) => {
        const base = await wire.factory(lifecycle);
        return {
          ...base,
          transport: {
            ...base.transport,
            async request(method, params, context) {
              if (method === "session.open") {
                openCount += 1;
                return {
                  ...identity,
                  ...context,
                  subscriptionId: `sub-${openCount}`,
                  threadId: params.threadId,
                  snapshot: structuredClone(currentObs),
                };
              }
              return base.transport.request(method, params, context);
            },
          },
        };
      }),
    );
    try {
      await until(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      const getThread = async () => (await services.snapshot()).projects[0].state.threads.thread;
      const gen1 = (await getThread()).displayHistory.viewGeneration;
      expect(openCount).toBe(1);

      // 真实重订（新 subscriptionId）即使在相同 snapshotId 下，也必须轮换 viewGeneration。
      wire.send({
        ...identity,
        subscriptionId: "sub-1",
        sequence: 1,
        event: "session.invalidated",
        reason: "resubscribe",
      });
      await vi.waitFor(async () => {
        expect(openCount).toBe(2);
        expect((await getThread()).displayHistory.viewGeneration).not.toBe(gen1);
      });

      // 真实重订伴随正文增量与新 snapshotId 时，因订阅所有权已更换，同样必须轮换 viewGeneration。
      const gen2 = (await getThread()).displayHistory.viewGeneration;
      currentObs = {
        thread: {
          id: "thread",
          turns: [
            {
              ...turnHead,
              items: [{ id: "tail-1", type: "agentMessage", text: "live + rebind delta" }],
            },
          ],
        },
        history: { snapshotId: "snap-2", nextCursor: "snap-2:p1", complete: false },
      };
      wire.send({
        ...identity,
        subscriptionId: "sub-2",
        sequence: 1,
        event: "session.invalidated",
        reason: "resubscribe",
      });
      await vi.waitFor(async () => {
        expect(openCount).toBe(3);
        const thread = await getThread();
        expect(thread.displayHistory.viewGeneration).not.toBe(gen2);
        expect(thread.turns[0].items[0].text).toBe("live + rebind delta");
      });
    } finally {
      disposeHostReadServices(services);
    }
  });
  it("takes only shell state from the desktop; projects, settings, tasks and side chats come from Host", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    const changed: unknown[] = [];
    page.addEventListener("areal-scheduled-tasks-changed", (event) =>
      changed.push((event as CustomEvent).detail),
    );
    const desktopState: Snapshot = {
      projects: [{ id: "alias", root: "/legacy", models: [{ id: "legacy-model" }] }],
      library: { settings: { busyEnter: "steer", httpProxy: "http://proxy.test" } },
      power: { enabled: true, active: false, error: null },
    };
    const desktop: PlatformServices = {
      snapshot: async () => desktopState,
      onState: () => () => {},
      chooseProject: async () => null,
      command: async () => {
        throw new Error("Native write invoked");
      },
      theme: async () => ({ dark: true, id: "dark" }),
      onTheme: () => () => {},
      preview: async () => {
        throw new Error("Native preview invoked");
      },
    };
    const side = {
      id: "side",
      conversation: {
        kind: "side",
        policy: { kind: "sideExecutableV2" },
        origin: { sourceThreadId: "thread" },
      },
      turns: [],
      desktop: {
        queue: { revision: 1, items: [] },
        interactions: [],
        interactionRevision: 2,
      },
    };
    const taskRow = {
      id: "task",
      projectId: "alias",
      revision: 1,
      mode: "scheduled",
      threadId: "task-anchor",
      latestRun: { id: "run", threadId: "run-thread", status: "completed" },
    };
    const wire = transport(observation, undefined, {
      projects: [{ ...project, taskRevision: "c:1" }],
      navigation: [{ ...navigation, settings: { busyEnter: "queue", fileOpenTarget: "zed" } }],
    });
    const reads: { method: string; params: Record<string, unknown> }[] = [];
    const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        identity: {
          ...base.identity,
          writeMethods: ["tasks.read", "manage.read", "desktop.command"],
        },
        transport: {
          ...base.transport,
          async request(method, params, context) {
            if (method === "session.watch")
              return {
                ...identity,
                subscriptionId: "side-subscription",
                ...context,
                threadId: params.threadId,
                snapshot: { thread: side },
              };
            return base.transport.request(method, params, context);
          },
          async write(method, params) {
            reads.push({ method, params });
            if (method === "manage.read") return { data: [] };
            if (method === "tasks.read")
              return { data: [taskRow], errors: [], owners: [], hasMore: false };
            throw new Error(`Unexpected ${method}`);
          },
        },
      };
    };
    const services = createHostReadServices(desktop, options(factory));
    try {
      await until(services);
      await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
      await vi.waitFor(async () =>
        expect((await services.snapshot()).projects[0].state.tasks?.task).toBeDefined(),
      );
      let snapshot = await services.snapshot();
      expect(snapshot.power).toEqual(desktopState.power);
      expect(snapshot.projects[0].root).toBe("/canonical");
      expect(snapshot.projects[0].models).toEqual([]);
      expect(snapshot.library?.settings).toMatchObject({
        busyEnter: "queue",
        fileOpenTarget: "zed",
        httpProxy: "http://proxy.test",
      });
      expect(snapshot.library?.settings.sidebarSort).toBe("manual");
      expect(snapshot.projects[0].state.tasks.task.runs).toEqual([taskRow.latestRun]);
      expect(reads[0]).toMatchObject({
        method: "tasks.read",
        params: { operation: "observe" },
      });
      // 任务运行对话按任务目录定位到所在项目，打开时走同一 Host 会话。
      await services.reads!.selectSession({ projectId: "alias", threadId: "run-thread" });
      expect(wire.requests.at(-1)).toMatchObject({
        method: "session.open",
        context: { projectId: "canonical" },
        params: { threadId: "run-thread" },
      });
      await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
      const stop = services.reads!.watch!({ projectId: "alias", threadId: "side" });
      await vi.waitFor(async () =>
        expect((await services.snapshot()).projects[0].state.threads.side).toBeDefined(),
      );
      snapshot = await services.snapshot();
      expect(snapshot.projects[0].state.threads.side).toMatchObject(side);
      expect(snapshot.projects[0].state.threads.thread.name).toBe("Host thread");
      expect(snapshot.projects[0].state.queues.side).toEqual(side.desktop.queue);
      expect(snapshot.projects[0].state.interactions.side).toEqual({ revision: 2, data: [] });
      wire.send({
        event: "session.updated",
        ...connection,
        subscriptionId: "side-subscription",
        projectId: "canonical",
        serviceGeneration: "core-gen",
        threadId: "side",
        view: "conversation",
        sequence: 1,
        patch: { turns: [], order: [], head: { thread: { ...side, name: "Side renamed" } } },
      });
      expect((await services.snapshot()).projects[0].state.threads.side.name).toBe("Side renamed");
      // 主会话的事件不会误改侧边讨论。
      expect((await services.snapshot()).projects[0].state.threads.thread.name).toBe("Host thread");
      stop();
      expect((await services.snapshot()).projects[0].state.threads.side).toBeUndefined();
      expect(wire.requests.at(-1)).toMatchObject({
        method: "subscription.close",
        params: { subscriptionId: "side-subscription" },
      });
      // Host 每次任务更新换标记；换了才重读，并通知打开的任务视图。
      wire.send({
        event: "shell.updated",
        ...connection,
        subscriptionId: "shell",
        sequence: 1,
        delta: {
          projects: { upsert: [{ ...project, taskRevision: "c:2" }], remove: [] },
          navigation: { upsert: [], remove: [] },
        },
      });
      await vi.waitFor(() => expect(changed).toEqual(["alias"]));
      expect(reads.filter((read) => read.method === "tasks.read")).toHaveLength(2);
      // 普通进程列表和任务目录共用 Host。
      await expect(
        call(services, "manage", {
          projectId: "alias",
          threadId: "thread",
          operation: "processes",
        }),
      ).resolves.toEqual({ data: [] });
      expect(reads.at(-1)?.method).toBe("manage.read");
    } finally {
      page.dispatchEvent(new Event("pagehide"));
      vi.unstubAllGlobals();
    }
  });
  it("preserves native history source identities, media and opaque cursor", async () => {
    const wire = transport();
    const services = createHostReadServices(undefined, options(wire.factory));
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    await services.reads!.loadOlder();
    const thread = (await services.snapshot()).projects[0].state.threads.thread;
    expect(thread.turns[0].items[0].historySource).toEqual({
      threadId: "original-thread",
      turnId: "original-turn",
      itemId: "original-item",
    });
    expect(thread.turns[0].items[0].content[0].media).toEqual({ uri: "core://native/media" });
    expect(thread.turns[1].items[0].arguments).toEqual({ native: [1, 2] });
    expect(thread.displayHistory.complete).toBe(true);
    expect(
      wire.requests.find((request) => request.method === "session.history")?.params,
    ).toMatchObject({ view: "own", cursor: "native-older" });
    expect(services.capabilities).toEqual({
      mutations: false,
      conversationSubmit: false,
      conversationCreate: false,
      native: false,
      library: false,
      taskCatalog: false,
      taskManage: false,
      bots: false,
      settings: [],
    });
    expect(wire.requests.map((request) => request.method)).toEqual([
      "shell.subscribe",
      "session.open",
      "session.history",
    ]);
  });
  it("rejects a deferred fragment with a different native body version", async () => {
    const text = JSON.stringify(entry),
      totalBytes = new TextEncoder().encode(text).length;
    const native = {
      thread: {
        id: "thread",
        turns: [
          {
            id: "turn",
            items: [
              {
                id: "original-item",
                type: "historyDeferred",
                originalType: "userMessage",
                cursor: "body",
                version: "expected",
                totalBytes,
              },
            ],
          },
        ],
      },
      history: { snapshotId: "history", complete: true, nextCursor: null },
    };
    const wire = transport(native, () => ({
      snapshotId: "history",
      complete: true,
      nextCursor: null,
      data: [
        {
          sourceThreadId: entry.sourceThreadId,
          sourceTurnId: entry.sourceTurnId,
          sourceItemId: entry.sourceItemId,
          sourceTurnStatus: entry.sourceTurnStatus,
          fragment: {
            text,
            offsetUtf8: 0,
            nextOffsetUtf8: totalBytes,
            totalBytes,
            version: "WRONG",
          },
        },
      ],
    }));
    const services = createHostReadServices(undefined, options(wire.factory));
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    await expect(services.reads!.loadItem("original-item")).rejects.toThrow("fragment identity");
    expect(
      (await services.snapshot()).projects[0].state.threads.thread.turns[0].items[0].type,
    ).toBe("historyDeferred");
  });
  it("restarts on HISTORY_ITEM_CHANGED, expands the new version, and enforces the 128 MiB budget", async () => {
    const updatedEntry = {
      ...entry,
      sourceThreadId: "thread",
      sourceTurnId: "turn",
      turn: { id: "turn", status: "completed" },
      item: {
        id: "original-item",
        type: "userMessage",
        content: [{ type: "text", text: "updated-v2-body" }],
      },
    };
    const updatedText = JSON.stringify(updatedEntry);
    const updatedBytes = new TextEncoder().encode(updatedText).length;
    const native = {
      thread: {
        id: "thread",
        turns: [
          {
            id: "turn",
            items: [
              {
                id: "original-item",
                type: "historyDeferred",
                originalType: "userMessage",
                cursor: "body-v1",
                version: "v1",
                totalBytes: 100,
              },
            ],
          },
        ],
      },
      history: { snapshotId: "history", complete: true, nextCursor: null },
    };
    const seenCursors: string[] = [];
    const wire = transport(native, (params) => {
      const cursor = String(params.cursor ?? "");
      seenCursors.push(cursor);
      if (cursor === "body-v1") {
        throw Object.assign(new Error("Item changed"), {
          code: "HISTORY_ITEM_CHANGED",
          coreError: { data: { reason: "HISTORY_ITEM_CHANGED", restartCursor: "body-v2" } },
        });
      }
      return {
        snapshotId: "history",
        complete: true,
        nextCursor: null,
        data: [
          {
            sourceThreadId: updatedEntry.sourceThreadId,
            sourceTurnId: updatedEntry.sourceTurnId,
            sourceItemId: updatedEntry.sourceItemId,
            sourceTurnStatus: updatedEntry.sourceTurnStatus,
            fragment: {
              text: updatedText,
              offsetUtf8: 0,
              nextOffsetUtf8: updatedBytes,
              totalBytes: updatedBytes,
              version: "v2",
            },
          },
        ],
      };
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    await services.reads!.loadItem("original-item");
    expect(seenCursors).toEqual(["body-v1", "body-v2"]);
    const expanded = (await services.snapshot()).projects[0].state.threads.thread.turns[0].items[0];
    expect(expanded.type).toBe("userMessage");
    expect(expanded.content[0].text).toBe("updated-v2-body");

    // 32 条并发 loading（各 4 MiB - 1 KiB）已占 127.97 MiB；第 33 条初值 100 B 放行，
    // 经 HISTORY_ITEM_CHANGED 重读膨胀为 1 MiB（< 4 MiB 单条上限，但超 128 MiB 全局预算）时必须被拒。
    const nearCapItems = Array.from({ length: 32 }, (_, idx) => ({
      id: `hold-${idx}`,
      type: "historyDeferred",
      originalType: "userMessage",
      cursor: `hold-cursor-${idx}`,
      version: `hold-v-${idx}`,
      totalBytes: 4 * 1024 * 1024 - 1024,
    }));
    const nativeGlobal = {
      thread: {
        id: "thread",
        turns: [
          {
            id: "turn",
            items: [
              ...nearCapItems,
              {
                id: "original-item",
                type: "historyDeferred",
                originalType: "userMessage",
                cursor: "body-v1",
                version: "v1",
                totalBytes: 100,
              },
            ],
          },
        ],
      },
      history: { snapshotId: "history", complete: true, nextCursor: null },
    };
    const pendingHolds: Array<(value: unknown) => void> = [];
    const wireGlobal = transport(nativeGlobal, (params) => {
      const cursor = String(params.cursor ?? "");
      if (cursor.startsWith("hold-cursor-")) {
        return new Promise((resolve) => {
          pendingHolds.push(resolve);
        });
      }
      if (cursor === "body-v1") {
        throw Object.assign(new Error("Item changed"), {
          code: "HISTORY_ITEM_CHANGED",
          coreError: { data: { reason: "HISTORY_ITEM_CHANGED", restartCursor: "body-v2" } },
        });
      }
      return {
        snapshotId: "history",
        complete: true,
        nextCursor: null,
        data: [
          {
            sourceThreadId: updatedEntry.sourceThreadId,
            sourceTurnId: updatedEntry.sourceTurnId,
            sourceItemId: updatedEntry.sourceItemId,
            sourceTurnStatus: updatedEntry.sourceTurnStatus,
            fragment: {
              text: updatedText,
              offsetUtf8: 0,
              nextOffsetUtf8: updatedBytes,
              totalBytes: 1024 * 1024,
              version: "v2",
            },
          },
        ],
      };
    });
    const servicesGlobal = createHostReadServices(undefined, options(wireGlobal.factory));
    await until(servicesGlobal);
    await servicesGlobal.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    const heldReads = nearCapItems.map((entry) =>
      servicesGlobal.reads!.loadItem(entry.id).catch(() => {}),
    );
    await vi.waitFor(() => expect(pendingHolds).toHaveLength(32));
    await expect(servicesGlobal.reads!.loadItem("original-item")).rejects.toThrow(
      "History items exceed display budget",
    );
    for (const releaseHold of pendingHolds) releaseHold({});
    await Promise.all(heldReads);
  });
  it("does not overwrite a cached V3 placeholder when a late V2 reread finishes", async () => {
    const olderV1 = {
      sourceThreadId: "thread",
      sourceTurnId: "older-turn",
      sourceItemId: "older-item",
      sourceTurnStatus: "completed",
      turn: { id: "older-turn", status: "completed" },
      item: {
        id: "older-item",
        type: "historyDeferred",
        originalType: "userMessage",
        cursor: "older-body-v1",
        version: "v1",
        totalBytes: 100,
      },
    };
    const olderV3 = {
      ...olderV1,
      item: {
        ...olderV1.item,
        cursor: "older-body-v3",
        version: "v3",
        totalBytes: 300,
      },
    };
    const v2Entry = {
      sourceThreadId: "thread",
      sourceTurnId: "older-turn",
      sourceItemId: "older-item",
      sourceTurnStatus: "completed",
      turn: { id: "older-turn", status: "completed" },
      item: {
        id: "older-item",
        type: "userMessage",
        content: [{ type: "text", text: "stale-v2-body" }],
      },
    };
    const v2Text = JSON.stringify(v2Entry);
    const v2Bytes = new TextEncoder().encode(v2Text).length;
    const native = {
      thread: {
        id: "thread",
        turns: [{ id: "latest-turn", status: "completed", items: [] }],
      },
      history: { snapshotId: "history", complete: false, nextCursor: "page-older" },
    };
    let pageCalls = 0;
    let releaseV2: ((value: unknown) => void) | undefined;
    const wire = transport(native, (params) => {
      const cursor = String(params.cursor ?? "");
      if (cursor === "page-older") {
        pageCalls += 1;
        return {
          snapshotId: "history",
          complete: true,
          nextCursor: null,
          data: [pageCalls === 1 ? olderV1 : olderV3],
        };
      }
      if (cursor === "older-body-v1") {
        throw Object.assign(new Error("Item changed"), {
          code: "HISTORY_ITEM_CHANGED",
          coreError: { data: { reason: "HISTORY_ITEM_CHANGED", restartCursor: "older-body-v2" } },
        });
      }
      if (cursor === "older-body-v2") {
        return new Promise((resolve) => {
          releaseV2 = resolve;
        });
      }
      throw new Error(`Unexpected cursor: ${cursor}`);
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    // 1. 先加载旧页（含 V1 占位），再触发 loadItem -> 收到 HISTORY_ITEM_CHANGED 后在 V2 分片处挂起。
    await services.reads!.loadOlder();
    const loadingV2 = services.reads!.loadItem("older-item");
    await vi.waitFor(() => expect(releaseV2).toBeDefined());

    // 2. 在 V2 返回前，同一页重读带回了更新后的 V3 占位。
    const pageId = (await services.snapshot()).projects[0].state.threads.thread.displayHistory
      .pageTopology[0].id;
    await services.reads!.loadOlder(pageId);
    expect(
      (await services.snapshot()).projects[0].state.threads.thread.turns[0].items[0],
    ).toMatchObject({ type: "historyDeferred", version: "v3", totalBytes: 300 });

    // 3. 迟到的 V2 返回后，绝不能覆盖已缓存的 V3 占位，也不能把 V3 展开成过期 V2 正文。
    releaseV2!({
      snapshotId: "history",
      complete: true,
      nextCursor: null,
      data: [
        {
          sourceThreadId: "thread",
          sourceTurnId: "older-turn",
          sourceItemId: "older-item",
          sourceTurnStatus: "completed",
          fragment: {
            text: v2Text,
            offsetUtf8: 0,
            nextOffsetUtf8: v2Bytes,
            totalBytes: v2Bytes,
            version: "v2",
          },
        },
      ],
    });
    await loadingV2;
    expect(
      (await services.snapshot()).projects[0].state.threads.thread.turns[0].items[0],
    ).toMatchObject({ type: "historyDeferred", version: "v3", totalBytes: 300 });
  });
  it("stops auto-reloading watched sessions on deterministic HISTORY_BUDGET_TOO_SMALL invalidation", async () => {
    const child = {
      thread: {
        id: "child",
        parentThreadId: "thread",
        turns: [{ id: "child-turn", status: "completed", items: [] }],
      },
      history: { snapshotId: "child-history", complete: true, nextCursor: null },
    };
    const wire = transport();
    let watchCalls = 0;
    let pushEvent: ((event: unknown) => void) | undefined;
    const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
      pushEvent = lifecycle.onEvent;
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        transport: {
          ...base.transport,
          async request(method, params, context) {
            if (method === "session.watch") {
              watchCalls += 1;
              return {
                ...identity,
                ...context,
                subscriptionId: "child-sub",
                threadId: "child",
                snapshot: child,
              };
            }
            return base.transport.request(method, params, context);
          },
        },
      };
    };
    const services = createHostReadServices(undefined, options(factory));
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    const release = services.reads!.watch!({ projectId: "alias", threadId: "child" });
    try {
      await vi.waitFor(async () =>
        expect((await services.snapshot()).projects[0].state.threads.child).toBeDefined(),
      );
      expect(watchCalls).toBe(1);
      pushEvent!({
        event: "session.invalidated",
        ...identity,
        projectId: "host-project",
        serviceGeneration: "generation",
        subscriptionId: "child-sub",
        threadId: "child",
        sequence: 1,
        error: {
          code: "HISTORY_BUDGET_TOO_SMALL",
          message: "对话内容超过当前加载范围",
          retryable: false,
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      // 确定性预算错误不应触发 session.watch 重开循环。
      expect(watchCalls).toBe(1);
    } finally {
      release();
    }
  });
  it("loads a watched child's older history and tool body on its own subscription", async () => {
    const body = {
      sourceThreadId: "child",
      sourceTurnId: "child-turn",
      sourceItemId: "tool",
      sourceTurnStatus: "completed",
      turn: { id: "child-turn", status: "completed" },
      item: { id: "tool", type: "dynamicToolCall", arguments: { path: "child" } },
    };
    const text = JSON.stringify(body);
    const totalBytes = new TextEncoder().encode(text).length;
    const child = {
      thread: {
        id: "child",
        parentThreadId: "thread",
        turns: [
          {
            id: "child-turn",
            status: "completed",
            items: [
              {
                id: "tool",
                type: "historyDeferred",
                originalType: "dynamicToolCall",
                cursor: "body",
                version: "v1",
                totalBytes,
              },
            ],
          },
        ],
      },
      history: { snapshotId: "child-history", complete: false, nextCursor: "child-older" },
    };
    const wire = transport();
    let holdHistory = false;
    let releaseHistory: (() => void) | undefined;
    const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        transport: {
          ...base.transport,
          async request(method, params, context) {
            if (method === "session.watch")
              return {
                ...identity,
                ...context,
                subscriptionId: "child-sub",
                threadId: "child",
                snapshot: child,
              };
            if (method === "session.history" && params.subscriptionId === "child-sub") {
              if (holdHistory)
                await new Promise<void>((resolve) => {
                  releaseHistory = resolve;
                });
              return {
                ...identity,
                ...context,
                subscriptionId: "child-sub",
                threadId: "child",
                page: {
                  snapshotId: "child-history",
                  complete: true,
                  nextCursor: null,
                  data:
                    params.cursor === "child-older"
                      ? [
                          {
                            ...entry,
                            sourceThreadId: "child",
                            sourceTurnId: "older-turn",
                            turn: { id: "older-turn", status: "completed" },
                          },
                        ]
                      : [
                          {
                            sourceThreadId: "child",
                            sourceTurnId: "child-turn",
                            sourceItemId: "tool",
                            sourceTurnStatus: "completed",
                            fragment: {
                              text,
                              offsetUtf8: 0,
                              nextOffsetUtf8: totalBytes,
                              totalBytes,
                              version: "v1",
                            },
                          },
                        ],
                },
              };
            }
            return base.transport.request(method, params, context);
          },
        },
      };
    };
    const services = createHostReadServices(undefined, options(factory));
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    const opened = await call(services, "open", { projectId: "alias", threadId: "child" });
    expect(opened.projects[0].state?.threads.child.id).toBe("child");
    expect(opened.projects[0].state?.threads.thread.id).toBe("thread");
    expect((await services.snapshot()).projects[0].state.threads.child).toBeUndefined();
    const listed = await call(services, "list", { projectId: "alias" });
    expect(listed.projects[0].state?.threads.thread.id).toBe("thread");
    const release = services.reads!.watch!({ projectId: "alias", threadId: "child" });
    try {
      await vi.waitFor(async () =>
        expect((await services.snapshot()).projects[0].state.threads.child).toBeDefined(),
      );
      await services.reads!.loadItem("tool", { projectId: "alias", threadId: "child" });
      expect(
        (await services.snapshot()).projects[0].state.threads.child.turns[0].items[0],
      ).toMatchObject({ type: "dynamicToolCall", arguments: { path: "child" } });
      expect((await services.snapshot()).projects[0].state.threads.thread.id).toBe("thread");
      const projected = (await services.snapshot()).projects[0].state.threads.child;
      expect(projected.displayHistory).toMatchObject({ supported: true, complete: false });
      await services.reads!.loadOlder(undefined, projected.displayHistory.viewGeneration);
      const paged = (await services.snapshot()).projects[0].state.threads;
      expect(paged.child.turns.map((turn: { id: string }) => turn.id)).toEqual([
        "older-turn",
        "child-turn",
      ]);
      expect(paged.thread.turns.map((turn: { id: string }) => turn.id)).toEqual(["latest-turn"]);
      const childUpdate = (sequence: number, turns: unknown[]) =>
        wire.send({
          ...identity,
          event: "session.updated",
          subscriptionId: "child-sub",
          threadId: "child",
          sequence,
          patch: {
            head: {
              ...child,
              history: { ...child.history, snapshotId: `child-history-${sequence}` },
            },
            turns,
          },
        });
      childUpdate(1, [
        { id: "next", head: { id: "next", status: "inProgress" }, order: [], items: [] },
      ]);
      const updated = (await services.snapshot()).projects[0].state.threads.child;
      expect(updated.turns.at(-1).id).toBe("next");
      expect(updated.turns[0].items[0]).toMatchObject({
        type: "dynamicToolCall",
        arguments: { path: "child" },
      });
      childUpdate(2, [
        {
          id: "child-turn",
          items: [{ id: "tool", value: { ...child.thread.turns[0].items[0], version: "v2" } }],
        },
      ]);
      expect(
        (await services.snapshot()).projects[0].state.threads.child.turns[0].items[0],
      ).toMatchObject({
        type: "historyDeferred",
        version: "v2",
      });
      holdHistory = true;
      const pending = services.reads!.loadItem("tool", { projectId: "alias", threadId: "child" });
      await vi.waitFor(() => expect(releaseHistory).toBeDefined());
      release();
      releaseHistory!();
      await expect(pending).rejects.toThrow("History read cancelled");
      expect((await services.snapshot()).projects[0].state.threads.child).toBeUndefined();
    } finally {
      release();
    }
  });
  it("reopens the live CLI selection with the same project ID after a full shell reload", async () => {
    const id = crypto.randomUUID();
    const cli = { ...project, projectId: id, alias: undefined };
    const refreshed = {
      ...navigation,
      bindings: [...navigation.bindings, { projectId: id, alias: id, projectless: false }],
    };
    const live = transport();
    const first = createHostReadServices(undefined, options(live.factory));
    const reload = transport(observation, undefined, {
      projects: [project, cli],
      navigation: [refreshed],
    });
    const second = createHostReadServices(undefined, options(reload.factory));
    try {
      await until(first);
      live.send({
        ...connection,
        event: "shell.updated",
        subscriptionId: "shell",
        sequence: 1,
        delta: { projects: { upsert: [cli], remove: [] }, navigation: { upsert: [], remove: [] } },
      });
      const selection = (await first.snapshot()).projects.find(
        (row) => row.hostProjectId === id,
      )!.id;
      expect(selection).toBe(id);
      await until(second);
      const bytes = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`host:${id}`)),
      );
      const oldSelection = Buffer.from(bytes).toString("hex").slice(0, 24);
      expect(await restoredCliProjectId(oldSelection, (await second.snapshot()).projects)).toBe(
        selection,
      );
      await second.reads!.selectSession({ projectId: selection, threadId: "thread" });
      const restored = (await second.snapshot()).projects.find((row) => row.id === selection);
      expect(restored?.state.threads.thread.executionProjectId).toBe(id);
      expect(reload.requests.find((row) => row.method === "session.open")?.context?.projectId).toBe(
        id,
      );
    } finally {
      disposeHostReadServices(first);
      disposeHostReadServices(second);
    }
  });
  it("uses the single Host navigation and refuses ambiguous preferences", async () => {
    const other = {
      ...navigation,
      sourceId: "other",
      projects: { alias: { title: "Other profile" } },
    };
    const wire = transport(observation, undefined, {
      projects: [project],
      navigation: [other, navigation],
    });
    const single = transport(observation, undefined, {
      projects: [project],
      navigation: [navigation],
    });
    const services = createHostReadServices(undefined, options(single.factory));
    await until(services);
    expect((await services.snapshot()).library?.projects.alias.title).toBe("Host project title");
    const unknown = createHostReadServices(undefined, options(wire.factory));
    await until(unknown);
    expect((await unknown.snapshot()).library?.projects).toEqual({});
    expect((await unknown.snapshot()).library?.settings).toEqual({});
    expect((await unknown.snapshot()).projects[0].id).toBe("canonical");
  });
  it("folds Worktree sessions into the logical project and reads their execution Core", async () => {
    const execution = {
      ...project,
      projectId: "execution",
      logicalProjectId: "canonical",
      alias: { sourceId: "source", projectId: "execution-alias" },
      serviceGeneration: "execution-gen",
      workspace: "/worktree",
      worktree: {
        state: "ready",
        directory: "/worktree",
        checkoutRoot: "/worktree",
        branch: "feature",
        base: "main",
        sourceRoot: "/canonical",
        requestId: "request",
        automatic: true,
      },
    };
    const shell = {
      projects: [{ ...project, summaries: { state: "fresh", items: [] } }, execution],
      navigation: [
        {
          ...navigation,
          bindings: [
            ...navigation.bindings,
            { projectId: "execution", alias: "execution-alias", projectless: false },
          ],
        },
      ],
    };
    const wire = transport(observation, undefined, shell);
    const services = createHostReadServices(undefined, options(wire.factory));
    await until(services);
    expect((await services.snapshot()).projects.map((project) => project.id)).toEqual(["alias"]);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    expect(wire.requests.find((request) => request.method === "session.open")?.context).toEqual({
      projectId: "execution",
      serviceGeneration: "execution-gen",
    });
    const thread = (await services.snapshot()).projects[0].state.threads.thread;
    expect(thread.executionRoot).toBe("/worktree");
    expect(thread.executionCore.serviceGeneration).toBe("execution-gen");
    expect(thread.worktree.branch).toBe("feature");
  });
  it("preserves Cloud ownership after reading the remote thread", async () => {
    const execution = {
      ...project,
      projectId: "cloud-session:source:record",
      logicalProjectId: "canonical",
      alias: { sourceId: "source", projectId: "record" },
      workspace: "cloud://record",
      summaries: {
        state: "fresh",
        items: [{ ...project.summaries.items[0], cloud: { sessionId: "record", connected: true } }],
      },
    };
    const wire = transport(observation, undefined, {
      projects: [{ ...project, summaries: { state: "fresh", items: [] } }, execution],
      navigation: [navigation],
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    const thread = (await services.snapshot()).projects[0].state.threads.thread;
    expect(thread.cloud).toEqual({ sessionId: "record", connected: true });
    expect(thread.executionProjectId).toBe("record");
  });
  it("retains unrelated project projections during a native session delta", async () => {
    const other = {
      ...project,
      projectId: "other",
      alias: { sourceId: "source", projectId: "other-alias" },
      workspace: "/other",
    };
    const wire = transport(observation, undefined, {
      projects: [project, other],
      navigation: [navigation],
    });
    const services = createHostReadServices(undefined, options(wire.factory));
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    const previous = (await services.snapshot()).projects[1];
    wire.send({
      ...identity,
      event: "session.updated",
      sequence: 1,
      patch: {
        turns: [
          {
            id: "latest-turn",
            items: [
              {
                id: "latest-item",
                value: { id: "latest-item", type: "agentMessage", text: "changed" },
              },
            ],
          },
        ],
      },
    });
    const next = await services.snapshot();
    expect(next.projects[1]).toBe(previous);
    expect(next.projects[0].state.threads.thread.turns[0].items[0].text).toBe("changed");
  });
  it("sends a saved task draft through its Host task owner", async () => {
    const wire = transport({
      ...observation,
      thread: {
        ...observation.thread,
        desktop: {
          configuration: {
            revision: 7,
            options: { appendInstructions: "AREAL_TASK_DRAFT_V1\nTime zone: Asia/Shanghai\n" },
          },
        },
      },
    });
    let loseReply = false;
    const write = vi.fn(async (method: string, params: JsonObject, ..._binding: unknown[]) => {
      if (method === "command.read")
        return { commandId: params.commandId, admissionState: "notFound" };
      if (method === "tasks.read")
        return {
          requestId: params.requestId,
          submissionUnknown: false,
          receipt: { threadId: "thread", turnId: "turn" },
        };
      if (loseReply) throw new Error("connection closed");
      return { threadId: "thread", turnId: "turn" };
    });
    const services = createHostReadServices(
      undefined,
      options(async (lifecycle) => {
        const opened = await wire.factory(lifecycle);
        return {
          ...opened,
          identity: {
            ...opened.identity,
            writeMethods: ["desktop.command", "session.send", "command.read", "tasks.read"],
          },
          transport: {
            ...opened.transport,
            async write(method, params, context, commandId) {
              if (
                method === "desktop.command" &&
                (params.request as JsonObject)?.operation === "inspect"
              )
                return {};
              return write(method, params, context, commandId);
            },
          },
        };
      }),
    );
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    const { call } = await import("./services.js");
    const requestId = "11111111-1111-4111-8111-111111111111";
    const message = { projectId: "alias", threadId: "thread", requestId, text: "Adjust weekdays" };
    expect(await call(services, "send", message)).toEqual({ threadId: "thread", turnId: "turn" });
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "desktop.command",
      {
        command: "manage",
        request: { ...message, operation: "taskDraftSend", timeZone: "Asia/Shanghai" },
      },
      null,
      undefined,
    );
    loseReply = true;
    const original = "22222222-2222-4222-8222-222222222222";
    await expect(call(services, "send", { ...message, requestId: original })).rejects.toMatchObject(
      {
        requestId: original,
        submissionUnknown: true,
      },
    );
    expect(
      await call(services, "reconcile", { projectId: "alias", requestId: original }),
    ).toMatchObject({
      outcomes: { [original]: { accepted: true, threadId: "thread", turnId: "turn" } },
    });
    expect(write.mock.calls.map(([method]) => method)).toEqual([
      "desktop.command",
      "desktop.command",
      "command.read",
      "tasks.read",
    ]);
  });
  it("routes complete conversation inputs and preserves unknown drafts without replay", async () => {
    const wire = transport({
      ...observation,
      thread: { ...observation.thread, desktop: { configuration: { revision: 7 } } },
    });
    const writes: Array<{
      method: string;
      params: Record<string, unknown>;
      projectId?: string;
      commandId?: string;
    }> = [];
    let admissionState = "accepted";
    let omitCreateTurnId = false;
    let failShellRefresh = false;
    let heldShellRefresh: Promise<void> | undefined;
    let shellRefreshHeld = false;
    const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
      const opened = await wire.factory(lifecycle);
      return {
        ...opened,
        identity: {
          ...opened.identity,
          writeMethods: ["session.create", "session.send", "session.control", "command.read"],
        },
        transport: {
          ...opened.transport,
          async request(method, params, context) {
            if (method === "shell.subscribe" && heldShellRefresh) {
              shellRefreshHeld = true;
              await heldShellRefresh;
            }
            if (failShellRefresh && method === "shell.subscribe")
              throw new Error("catalog unavailable");
            return opened.transport.request(method, params, context);
          },
          async write(method, params, context, commandId) {
            writes.push({ method, params, projectId: context?.projectId, commandId });
            return {
              admissionState,
              commandId: method === "command.read" ? params.commandId : commandId,
              method: method === "command.read" ? "session.send" : method,
              target: { threadId: "thread" },
              threadId: "thread",
              ...(omitCreateTurnId && method === "session.create" ? {} : { turnId: "turn" }),
              ...(method === "session.control"
                ? { receipt: { messageId: "u-steer" } }
                : { nativeRequestId: commandId }),
            };
          },
        },
      };
    };
    const services = createHostReadServices(undefined, options(factory));
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    const { call } = await import("./services.js");
    const requestId = "11111111-1111-4111-8111-111111111111";
    const creation = {
      projectId: "alias",
      requestId,
      model: { providerId: "provider", modelId: "model" },
      parameters: { reasoningEffort: "high" },
      options: { permissionPreset: "ask" as const },
      worktree: { mode: "source" as const },
    };
    expect(await call(services, "create", creation)).toEqual({ threadId: "thread", requestId });
    expect(writes.at(-1)).toMatchObject({
      method: "session.create",
      projectId: "canonical",
      commandId: requestId,
      params: {
        model: creation.model,
        parameters: creation.parameters,
        options: creation.options,
        worktree: creation.worktree,
      },
    });
    expect(writes.at(-1)?.params).not.toHaveProperty("projectId");
    const oneRttRequestId = "44444444-4444-4444-8444-444444444444";
    expect(
      await call(services, "create", {
        ...creation,
        requestId: oneRttRequestId,
        firstMessage: { text: "hello 1-rtt" },
      }),
    ).toEqual({
      threadId: "thread",
      requestId: oneRttRequestId,
      commandId: oneRttRequestId,
      turnId: "turn",
    });
    expect(writes.at(-1)).toMatchObject({
      method: "session.create",
      projectId: "canonical",
      commandId: oneRttRequestId,
      params: {
        model: creation.model,
        parameters: creation.parameters,
        options: creation.options,
        worktree: creation.worktree,
        firstMessage: { text: "hello 1-rtt" },
      },
    });
    const missingTurnRequestId = "55555555-5555-4555-8555-555555555555";
    omitCreateTurnId = true;
    await expect(
      call(services, "create", {
        ...creation,
        requestId: missingTurnRequestId,
        firstMessage: { text: "missing turn receipt" },
      }),
    ).rejects.toMatchObject({
      requestId: missingTurnRequestId,
      submissionUnknown: true,
    });
    omitCreateTurnId = false;
    let releaseShell!: () => void;
    heldShellRefresh = new Promise<void>((resolve) => {
      releaseShell = resolve;
    });
    const heldRequestId = "33333333-3333-4333-8333-333333333333";
    try {
      const result = await Promise.race([
        call(services, "create", { ...creation, requestId: heldRequestId }),
        new Promise((resolve) => setTimeout(() => resolve("blocked by shell"), 0)),
      ]);
      expect(shellRefreshHeld).toBe(true);
      expect(result).toEqual({ threadId: "thread", requestId: heldRequestId });
    } finally {
      heldShellRefresh = undefined;
      releaseShell();
    }
    failShellRefresh = true;
    await expect(
      call(services, "create", { ...creation, requestId: "22222222-2222-4222-8222-222222222222" }),
    ).resolves.toEqual({ threadId: "thread", requestId: "22222222-2222-4222-8222-222222222222" });
    failShellRefresh = false;

    const message = {
      projectId: "alias",
      threadId: "thread",
      text: "continue",
      attachments: [{ type: "file" as const, url: "areal://blob/test", mimeType: "text/plain" }],
      conversationQuotes: [{ text: "quoted" }],
      contextParts: [
        {
          type: "reviewComment" as const,
          comment: {
            id: "comment",
            path: "src/app.ts",
            root: "/workspace",
            scope: "branch",
            ref: "main",
            token: "token",
            head: "head",
            base: "base",
            side: "additions" as const,
            start: 3,
            end: 3,
            snippet: "const value = 1;",
            body: "Please extract this value.",
          },
        },
      ],
      mcpContent: [{ type: "text" as const, text: "app content" }],
      expectedTurnId: "turn",
      enqueue: true,
    };
    expect(await call(services, "send", message)).toEqual({ threadId: "thread", turnId: "turn" });
    expect(writes.at(-1)).toMatchObject({
      method: "session.send",
      projectId: "canonical",
      params: {
        expectedConfigRevision: 7,
        attachments: message.attachments,
        conversationQuotes: message.conversationQuotes,
        contextParts: message.contextParts,
        mcpContent: message.mcpContent,
      },
    });
    expect(writes.at(-1)?.params).not.toHaveProperty("enqueue");
    expect(writes.at(-1)?.params).not.toHaveProperty("expectedTurnId");
    expect(await call(services, "steer", message)).toEqual({
      threadId: "thread",
      turnId: "turn",
      messageId: "u-steer",
    });
    expect(writes.at(-1)).toMatchObject({
      method: "session.control",
      params: {
        operation: "steer",
        values: {
          expectedTurnId: "turn",
          attachments: message.attachments,
          conversationQuotes: message.conversationQuotes,
          contextParts: message.contextParts,
          mcpContent: message.mcpContent,
        },
      },
    });
    admissionState = "pending";
    const before = writes.length;
    const unknown = await call(services, "send", message).catch((error: unknown) => error);
    expect(unknown).toMatchObject({
      submissionUnknown: true,
      requestId: expect.any(String),
      outcome: {
        kind: "unconfirmed",
        operation: { method: "turn/start", target: { kind: "thread", threadId: "thread" } },
      },
    });
    expect(writes).toHaveLength(before + 1);
    const original = unknown as Error & {
      requestId: string;
      outcome: { operation: import("./recoveryPresentation.js").RecoveryOperation };
    };
    await call(services, "reconcile", { projectId: "alias", requestId: original.requestId });
    expect(
      recoveredOutcome(
        (await services.snapshot()).projects[0],
        original.requestId,
        "thread",
        original.outcome.operation,
      ),
    ).toBeUndefined();
    admissionState = "accepted";
    await call(services, "reconcile", { projectId: "alias", requestId: original.requestId });
    const reconciled = (await services.snapshot()).projects[0];
    expect(
      recoveredOutcome(reconciled, original.requestId, "thread", original.outcome.operation),
    ).toMatchObject({ accepted: true, status: "completed" });
    expect(writes.at(-1)).toMatchObject({
      method: "command.read",
      params: { commandId: original.requestId },
    });
    expect(writes.filter((write) => write.method === "session.send")).toHaveLength(2);
    const plugin = {
      pluginId: "example@local",
      componentId: "commands/review.md",
      installedDigest: "installed",
      arguments: "file with spaces.ts --strict",
    };
    await call(services, "send", {
      projectId: "alias",
      threadId: "thread",
      text: "",
      command: plugin,
      requestId,
    });
    expect(writes.at(-1)).toEqual({
      method: "session.send",
      projectId: "canonical",
      commandId: requestId,
      params: { threadId: "thread", expectedConfigRevision: 7, text: "", command: plugin },
    });
    expect(services.capabilities).toMatchObject({
      mutations: false,
      conversationSubmit: true,
      conversationCreate: true,
    });
  });

  it("checks the exact original native configuration when the gateway has no receipt", async () => {
    const wire = transport(observation);
    const requestId = "44444444-4444-4444-8444-444444444444";
    const outcome = {
      status: "completed",
      accepted: true,
      threadId: "thread",
      operation: {
        method: "areal/thread/configure",
        requestId,
        target: { kind: "thread" as const, threadId: "thread" },
      },
    };
    const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
    const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
      const opened = await wire.factory(lifecycle);
      return {
        ...opened,
        identity: { ...opened.identity, writeMethods: ["command.read", "desktop.command"] },
        transport: {
          ...opened.transport,
          async write(method, params) {
            writes.push({ method, params });
            if (method === "command.read")
              return { commandId: requestId, admissionState: "notFound", submissionUnknown: true };
            return { outcomes: { [requestId]: outcome } };
          },
        },
      };
    };
    const services = createHostReadServices(undefined, options(factory));
    await until(services);
    const { call } = await import("./services.js");
    await expect(call(services, "reconcile", { projectId: "alias", requestId })).resolves.toEqual({
      outcomes: { [requestId]: outcome },
    });
    expect(writes).toEqual([
      { method: "command.read", params: { commandId: requestId } },
      {
        method: "desktop.command",
        params: { command: "reconcile", request: { projectId: "alias", requestId } },
      },
    ]);
    expect(
      recoveredOutcome(
        (await services.snapshot()).projects[0],
        requestId,
        "thread",
        outcome.operation,
      ),
    ).toEqual(outcome);
  });

  it("routes stop and approvals through Host receipts without retrying a declined stop", async () => {
    const pending = {
      threadId: "thread",
      requestId: "approval",
      turnId: "latest-turn",
      kind: "approval",
      status: "pending",
      argumentsDigest: "a".repeat(64),
    };
    const native = {
      ...observation,
      thread: { ...observation.thread, desktop: { interactions: [pending] } },
    };
    const wire = transport(native);
    const writes: { method: string; params: Record<string, unknown>; commandId?: string }[] = [];
    let stopReply: unknown = { admissionState: "accepted" };
    const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
      const opened = await wire.factory(lifecycle);
      return {
        identity: {
          ...opened.identity,
          writeMethods: ["turn.stop", "interaction.respond", "attention.read"],
        },
        transport: {
          ...opened.transport,
          async write(method, params, _context, commandId) {
            writes.push({ method, params, commandId });
            if (method === "attention.read")
              return params.cursor
                ? { reviewToken: "token", argumentsDigest: "b".repeat(64) }
                : { nextCursor: "more" };
            if (method === "turn.stop" && stopReply instanceof Error) throw stopReply;
            return method === "turn.stop" ? stopReply : { admissionState: "accepted" };
          },
        },
      };
    };
    const native_ = vi.fn(async () => ({ ok: false as const, error: { message: "desktop path" } }));
    const desktop: PlatformServices = {
      snapshot: async () => ({ projects: [] }),
      onState: () => () => {},
      chooseProject: async () => null,
      command: native_ as PlatformServices["command"],
      theme: async () => ({ dark: true, id: "dark" }),
      onTheme: () => () => {},
      preview: async () => ({}),
    };
    const services = createHostReadServices(desktop, options(factory));
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    const { call } = await import("./services.js");
    const stop = {
      projectId: "alias",
      threadId: "thread",
      turnId: "latest-turn",
      requestId: "11111111-1111-4111-8111-111111111111",
    };
    await call(services, "stop", stop);
    expect(writes.at(-1)).toMatchObject({
      method: "turn.stop",
      commandId: stop.requestId,
      params: { threadId: "thread", expectedTurnId: "latest-turn" },
    });
    expect(native_).not.toHaveBeenCalled();
    stopReply = { admissionState: "unknown", commandId: "lost" };
    await expect(call(services, "stop", stop)).rejects.toMatchObject({
      requestId: stop.requestId,
      submissionUnknown: true,
      outcome: {
        kind: "unconfirmed",
        operation: { method: "turn/interrupt", requestId: stop.requestId },
      },
    });
    stopReply = { admissionState: "pending" };
    await expect(call(services, "stop", stop)).rejects.toMatchObject({
      submissionUnknown: true,
      requestId: stop.requestId,
    });
    expect(native_).not.toHaveBeenCalled();
    stopReply = Object.assign(new Error("workflow"), { code: "TASK_CONTROL_REQUIRED" });
    await expect(call(services, "stop", stop)).rejects.toMatchObject({
      code: "TASK_CONTROL_REQUIRED",
    });
    expect(native_).not.toHaveBeenCalled();
    await call(services, "respond", {
      projectId: "alias",
      threadId: "thread",
      requestId: "approval",
      decision: "allowSession",
    });
    expect(writes.at(-1)).toMatchObject({
      method: "interaction.respond",
      params: {
        threadId: "thread",
        turnId: "latest-turn",
        interactionId: "approval",
        decision: "allowSession",
        argumentsDigest: "b".repeat(64),
        reviewToken: "token",
      },
    });
    expect(writes.filter((entry) => entry.method === "attention.read")).toHaveLength(2);
    expect(native_).not.toHaveBeenCalled();
  });
});

it("reprojects completed inspection and fences its connection and Core generation", () => {
  let connectionId = "connection";
  const client = {
    snapshot: () => ({ connection: "ready", identity: { ...connection, connectionId } }),
    readsSnapshot: () => ({ session: { state: "fresh" } }),
  };
  const config = { revision: 1, defaultModelRevision: "v1" };
  const inspections = new Map([
    [
      "alias:thread",
      {
        identity: configurationIdentity(config),
        scope: JSON.stringify([connectionId, "core-gen"]),
        value: undefined as Record<string, unknown> | undefined,
      },
    ],
  ]);
  const projectSnapshot = createHostSnapshotProjector(
    client as never,
    undefined,
    options(transport().factory),
    new Map(),
    new Map(),
    new Map(),
    new Map(),
    inspections,
  );
  const shell = { snapshot: { projects: [project], navigation: [navigation] } };
  const session = { ...identity, access: { kind: "live" } };
  const native = { thread: { ...observation.thread, desktop: { configuration: config } } };
  const extras = {
    watched: new Map(),
    tasks: new Map(),
    historyVersion: 0,
    commandOutcomes: new Map(),
  };
  const read = (shellValue = shell) =>
    projectSnapshot(shellValue as never, true, session as never, native as never, extras).snapshot
      .projects[0].configurations.thread as Record<string, unknown>;
  expect(read().modelName).toBeUndefined();
  inspections.get("alias:thread")!.value = { modelName: "resolved" };
  expect(read().modelName).toBe("resolved");
  connectionId = "replacement";
  expect(read().modelName).toBeUndefined();
  connectionId = "connection";
  const next = {
    snapshot: { ...shell.snapshot, projects: [{ ...project, serviceGeneration: "next" }] },
  };
  const nextSession = { ...session, serviceGeneration: "next" };
  const replacement = projectSnapshot(
    next as never,
    true,
    nextSession as never,
    native as never,
    extras,
  ).snapshot.projects[0].configurations.thread as Record<string, unknown>;
  expect(replacement.modelName).toBeUndefined();
});

it("preserves safe Host rejection detail and reason for diagnosis", () => {
  expect(() =>
    settleHostCommand({
      commandId: "original",
      admissionState: "rejected",
      error: {
        code: "INVALID_PARAMS",
        message: "expectedRevision does not match",
        reason: "configurationChanged",
      },
    }),
  ).toThrow("expectedRevision does not match");
});

it("uses the native attachment identity and Host state as the execution authority", () => {
  const client = {
    snapshot: () => ({ connection: "ready", identity: connection }),
    readsSnapshot: () => ({ session: { state: "fresh" } }),
  };
  const projector = createHostSnapshotProjector(
    client as never,
    {} as never,
    options(transport().factory),
    new Map(),
    new Map(),
    new Map(),
    new Map(),
  );
  const extras = {
    watched: new Map(),
    tasks: new Map(),
    historyVersion: 0,
    commandOutcomes: new Map(),
  };
  const projectState = (
    hostGeneration: string,
    state: ShellProject["state"],
    suppressed: boolean,
    workspaceAvailable = true,
    blocked = false,
  ) =>
    projector(
      {
        snapshot: {
          projects: [
            {
              ...project,
              state,
              workspaceAvailable,
              executionReady: workspaceAvailable && state === "ready",
              scheduleActivationSuppressed: suppressed,
            },
          ],
          navigation: [navigation],
        },
      } as never,
      true,
      undefined,
      undefined,
      {
        ...extras,
        desktopSnapshot: {
          connection: { state: "ready" },
          verifiedDesktopHost: { hostId: connection.hostId, generation: hostGeneration },
          networkPolicy: { blocked },
          // 原生 Main 不再维护 Node 项目镜像，过期镜像不能改变 Host 的可执行事实。
          projects: [
            { id: "alias", state: { connected: false }, scheduling: { suppressed: true } },
          ],
        },
      } as never,
    ).snapshot.projects[0];
  expect(projectState(connection.hostGeneration, "ready", false, false)).toMatchObject({
    localExecutionReady: false,
  });
  expect(projectState(connection.hostGeneration, "ready", false, true, true)).toMatchObject({
    localExecutionReady: false,
  });
  expect(projectState("old-host", "ready", false)).toMatchObject({
    localExecutionReady: false,
    state: { connected: false },
    scheduling: { suppressed: false },
  });
  expect(projectState(connection.hostGeneration, "stopped", false)).toMatchObject({
    localExecutionReady: false,
    state: { connected: false, hostState: "stopped" },
    scheduling: { suppressed: false },
  });
  expect(projectState(connection.hostGeneration, "stopped", true)).toMatchObject({
    localExecutionReady: false,
    state: { connected: false },
    scheduling: { suppressed: true },
  });
  expect(projectState(connection.hostGeneration, "ready", true)).toMatchObject({
    localExecutionReady: true,
    state: { connected: true },
    scheduling: { suppressed: true },
  });
  expect(projectState(connection.hostGeneration, "ready", false)).toMatchObject({
    localExecutionReady: true,
    state: { connected: true },
    scheduling: { suppressed: false },
  });
});
it.each(["warmup failure", "changed connection", "invalid receipt"])(
  "settles only the original projectless preparation on %s",
  async (scenario) => {
    const closed = { ...project, state: "stopped", serviceGeneration: undefined };
    const wire = transport(observation, undefined, {
      projects: [closed],
      navigation: [navigation],
    });
    const request =
      scenario === "warmup failure"
        ? { operation: "scratch" as const }
        : { operation: "prepare" as const, requestId: crypto.randomUUID() };
    const receipt = { projectId: "alias", cwd: "/canonical" };
    let connections = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = vi.fn(async (method, params) => {
      if (method === "project.activate") throw new Error("prewarm failed");
      expect(params).toEqual({ sourceId: "source", command: "projectless", request });
      await gate;
      return scenario === "invalid receipt" ? { projectId: "alias" } : receipt;
    });
    const services = createHostReadServices(
      undefined,
      options(async (lifecycle) => {
        const base = await wire.factory(lifecycle);
        const connectionId = connections++ === 0 ? connection.connectionId : "replacement";
        return {
          identity: {
            ...base.identity,
            connectionId,
            writeMethods: ["desktop.command", "project.activate"],
          },
          transport: {
            ...base.transport,
            write,
            async request(method, params, context) {
              const value = await base.transport.request(method, params, context);
              return method === "shell.subscribe" && value && typeof value === "object"
                ? { ...value, connectionId }
                : value;
            },
          },
        };
      }),
    );
    try {
      await until(services);
      const prepared = call(services, "projectless", request);
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      if (scenario === "changed connection") await services.workbench!.call("connectService", {});
      release();
      if (scenario === "invalid receipt") {
        await expect(prepared).rejects.toMatchObject({
          code: "DESKTOP_RESPONSE_INVALID",
          submissionUnknown: true,
          requestId: request.requestId,
        });
      } else {
        await expect(prepared).resolves.toEqual(receipt);
      }
      expect(write.mock.calls.map(([method]) => method)).toEqual(
        scenario === "warmup failure"
          ? ["desktop.command", "project.activate"]
          : ["desktop.command"],
      );
    } finally {
      release();
      disposeHostReadServices(services);
    }
  },
);

it.each([false, true])(
  "connects a foreground project through native Host (resume=%s)",
  async (resumeScheduling) => {
    let generation = "core-gen";
    let blockedAttempts = 2;
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    let phase = "stopped";
    const wire = transport();
    const activated: unknown[] = [];
    const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        identity: { ...base.identity, writeMethods: ["project.activate", "desktop.command"] },
        transport: {
          ...base.transport,
          async request(method, params, context) {
            if (method === "shell.subscribe")
              return {
                ...identity,
                subscriptionId: "shell",
                sequence: 0,
                snapshot: {
                  projects: [
                    {
                      ...project,
                      state: phase,
                      serviceGeneration: phase === "ready" ? generation : undefined,
                    },
                  ],
                  navigation: [navigation],
                },
              };
            return base.transport.request(method, params, context);
          },
          async write(method, params, context) {
            expect(method).toBe(resumeScheduling ? "desktop.command" : "project.activate");
            if (blockedAttempts > 0) {
              blockedAttempts--;
              return {
                projectId: "canonical",
                state: "blocked",
                reason: "activationIncomplete",
                ...(blockedAttempts ? { error: { code: "storageLocked" } } : {}),
              };
            }
            activated.push({ params, context });
            phase = "ready";
            return { projectId: "canonical", state: "ready", serviceGeneration: "core-gen" };
          },
        },
      };
    };
    const services = createHostReadServices(undefined, options(factory));
    try {
      await until(services);
      const connectRequest = {
        projectId: "alias",
        ...(resumeScheduling ? { resumeScheduling: true } : {}),
      };
      await expect(call(services, "connect", connectRequest)).rejects.toMatchObject({
        code: "ACTIVATION_BLOCKED",
        causeCode: "storageLocked",
        message: "暂时无法读取本地凭据。请检查凭据存储是否可访问后重试。",
      });
      await expect(call(services, "connect", connectRequest)).rejects.toMatchObject({
        code: "ACTIVATION_BLOCKED",
        message: "项目暂时无法启动，请重试或查看详情。",
      });
      const result = await call(services, "connect", {
        projectId: "alias",
        ...(resumeScheduling ? { resumeScheduling: true } : {}),
      });
      expect(result).toMatchObject({ projects: [{ id: "alias", state: { connected: true } }] });
      expect(activated).toEqual(
        resumeScheduling
          ? [
              {
                params: {
                  sourceId: "source",
                  command: "connect",
                  request: { projectId: "alias", resumeScheduling: true },
                },
                context: null,
              },
            ]
          : [{ params: {}, context: { projectId: "canonical" } }],
      );
      generation = "replacement";
      await expect(call(services, "connect", connectRequest)).rejects.toMatchObject({
        code: "RESYNC_REQUIRED",
      });
      await expect(
        call(services, "connect", { projectId: "another", resumeScheduling: true }),
      ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE", submissionUnknown: false });
      expect(activated).toHaveLength(2);
    } finally {
      page.dispatchEvent(new Event("pagehide"));
      vi.unstubAllGlobals();
    }
  },
);

it("settles connect with resumeScheduling after explicitlyStopped only when shell refresh reveals a newly adopted ready generation", async () => {
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  let phase: ShellProject["state"] = "stopped";
  let serviceGeneration: string | undefined;
  let adoptOnConnect: false | "resume" | "plain" = false;
  let failRefresh = false;
  const wire = transport();
  const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
    const base = await wire.factory(lifecycle);
    return {
      ...base,
      identity: { ...base.identity, writeMethods: ["project.activate", "desktop.command"] },
      transport: {
        ...base.transport,
        async request(method, params, context) {
          if (method === "shell.subscribe") {
            if (failRefresh) throw new Error("refresh failed");
            return {
              ...identity,
              subscriptionId: "shell",
              sequence: 0,
              snapshot: {
                projects: [
                  {
                    ...project,
                    state: phase,
                    serviceGeneration,
                    scheduleActivationSuppressed: true,
                  },
                ],
                navigation: [navigation],
              },
            };
          }
          return base.transport.request(method, params, context);
        },
        async write(method, params) {
          if (method === "project.activate") {
            expect(params).toEqual({});
          } else {
            expect(method).toBe("desktop.command");
            expect(params).toEqual({
              sourceId: "source",
              command: "connect",
              request: { projectId: "alias", resumeScheduling: true },
            });
          }
          if (adoptOnConnect) {
            phase = "ready";
            serviceGeneration = adoptOnConnect === "plain" ? "adopted-plain-gen" : "adopted-gen";
          }
          return {
            projectId: "canonical",
            activationId: adoptOnConnect ? "act-adopted" : "act-stopped",
            state: "blocked",
            reason: "explicitlyStopped",
          };
        },
      },
    };
  };
  const services = createHostReadServices(undefined, options(factory));
  try {
    await until(services);
    await expect(
      services.writes!.route("connect", { projectId: "alias", resumeScheduling: true }),
    ).rejects.toMatchObject({
      code: "ACTIVATION_BLOCKED",
      activationReason: "explicitlyStopped",
    });

    adoptOnConnect = "resume";
    failRefresh = true;
    await expect(
      services.writes!.route("connect", { projectId: "alias", resumeScheduling: true }),
    ).rejects.toMatchObject({
      code: "ACTIVATION_BLOCKED",
      activationReason: "explicitlyStopped",
    });

    failRefresh = false;
    await expect(
      services.writes!.route("connect", { projectId: "alias", resumeScheduling: true }),
    ).resolves.toEqual({ routed: true });
    expect((await services.snapshot()).projects[0]).toMatchObject({
      id: "alias",
      core: { serviceGeneration: "adopted-gen" },
      scheduling: { suppressed: true },
      state: { hostState: "ready" },
    });

    await expect(
      services.writes!.route("connect", { projectId: "alias", resumeScheduling: true }),
    ).rejects.toMatchObject({
      code: "ACTIVATION_BLOCKED",
      activationReason: "explicitlyStopped",
    });

    adoptOnConnect = "plain";
    await expect(services.writes!.route("connect", { projectId: "alias" })).resolves.toEqual({
      routed: true,
    });
    expect((await services.snapshot()).projects[0]).toMatchObject({
      id: "alias",
      core: { serviceGeneration: "adopted-plain-gen" },
      scheduling: { suppressed: true },
      state: { hostState: "ready" },
    });
  } finally {
    page.dispatchEvent(new Event("pagehide"));
    disposeHostReadServices(services);
    vi.unstubAllGlobals();
  }
});

it("browser Host services apply explicit light/dark theme choices and react to system changes", async () => {
  let systemDark = false;
  const listeners = new Set<() => void>();
  const originalMatchMedia = globalThis.matchMedia;
  globalThis.matchMedia = ((query: string) =>
    ({
      matches: query.includes("dark") ? systemDark : false,
      media: query,
      addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_event: string, listener: () => void) => listeners.delete(listener),
    }) as unknown as MediaQueryList) as typeof globalThis.matchMedia;
  const services = createHostReadServices(undefined, {
    bootstrap: async () => {
      throw new Error("unused");
    },
    origin: "http://127.0.0.1",
    transport: () => {
      throw new Error("unused");
    },
  });
  try {
    expect(await services.theme("data-dense")).toEqual({ dark: true, id: "data-dense" });
    expect(await services.theme("soft-glass")).toEqual({ dark: false, id: "soft-glass" });
    expect(await services.theme("system")).toEqual({ dark: false, id: "soft-glass" });
    const observed: { dark: boolean; id: string }[] = [];
    const unsubscribe = services.onTheme((next) => observed.push(next));
    systemDark = true;
    for (const listener of listeners) listener();
    expect(observed).toEqual([{ dark: true, id: "data-dense" }]);
    // 显式选择浅色后，系统配色变化不再覆盖用户选择。
    await services.theme("soft-glass");
    systemDark = false;
    for (const listener of listeners) listener();
    expect(observed).toHaveLength(1);
    unsubscribe();
  } finally {
    disposeHostReadServices(services);
    globalThis.matchMedia = originalMatchMedia;
  }
});

it.each([
  "connect and submit",
  "PERSISTED_HISTORY_UNAVAILABLE",
  "RESOURCE_BUSY",
  "CORE_UNAVAILABLE",
  "UNAUTHORIZED",
  "cancel",
  "nativeTaskAgent",
  "readOnly",
  "authoritative history",
])("guards the original execution worktree during staged send: %s", verifyWorktreeSend);
async function verifyWorktreeSend(scenario: string) {
  const original = scenario === "connect and submit";
  const early = /^[A-Z_]+$/.test(scenario) || scenario === "cancel";
  let failRead!: (error: Error) => void;
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  let worktreePhase: ShellProject["state"] = "stopped";
  let pendingOnce = original;
  let shellReads = 0;
  const activated: string[] = [];
  const sent: Array<{ method: string; projectId: string }> = [];
  const worktreeProject: ShellProject = {
    ...project,
    projectId: "worktree-canonical",
    alias: { sourceId: "source", projectId: "worktree-alias" },
    logicalProjectId: "canonical",
    workspace: "/work/wt",
    state: "stopped",
    serviceGeneration: undefined,
    worktree: {
      state: "ready",
      directory: "/work/wt",
      checkoutRoot: "/work/wt",
      branch: "feature",
      base: "main",
      sourceRoot: "/canonical",
      requestId: "request",
      automatic: true,
    },
    summaries: {
      state: "fresh",
      items: [{ ...project.summaries.items[0], id: "wt-thread" }],
    },
  };
  const worktreeNav = {
    ...navigation,
    bindings: [
      ...navigation.bindings,
      { projectId: "worktree-canonical", alias: "worktree-alias", projectless: false },
    ],
  };
  const liveObservation = {
    ...observation,
    thread: {
      ...observation.thread,
      id: "wt-thread",
      turns: [{ id: "older", status: "completed", items: [{ type: "userMessage", id: "prior" }] }],
      ...(scenario === "nativeTaskAgent" ? { source: "nativeTaskAgent" } : {}),
      desktop: { configuration: { revision: 11, options: { readOnly: scenario === "readOnly" } } },
    },
  };
  const wire = transport(liveObservation);
  const factory: NonNullable<HostClientOptions["transport"]> = async (lifecycle) => {
    const base = await wire.factory(lifecycle);
    return {
      ...base,
      identity: {
        ...base.identity,
        persistedHistory: true,
        writeMethods: ["project.activate", "session.send"],
      },
      transport: {
        ...base.transport,
        async request(method, reqParams, context) {
          if (method === "shell.subscribe") {
            shellReads++;
            return {
              ...identity,
              subscriptionId: "shell",
              snapshot: {
                projects: [
                  original
                    ? { ...project, state: "stopped", serviceGeneration: undefined }
                    : project,
                  {
                    ...worktreeProject,
                    state: worktreePhase,
                    serviceGeneration: worktreePhase === "ready" ? "wt-gen" : undefined,
                  },
                ],
                navigation: [worktreeNav],
              },
            };
          }
          if (method === "session.openPersisted" && early)
            return new Promise((_, reject) => {
              failRead = reject;
            });
          if (method === "session.openPersisted")
            return {
              ...identity,
              ...context,
              projectId: "worktree-canonical",
              serviceGeneration: "old-wt-gen",
              threadId: "wt-thread",
              snapshot: {
                ...observation,
                thread: {
                  ...observation.thread,
                  id: "wt-thread",
                  desktop: { configuration: { revision: 5 } },
                },
              },
              access: { kind: "persisted", readOnly: true, snapshotId: "saved" },
            };
          if (method === "session.open") return base.transport.request(method, reqParams, context);
          return base.transport.request(method, reqParams, context);
        },
        async write(method, _params, context, commandId) {
          if (method === "project.activate") {
            const targetId = String(context?.projectId ?? "");
            activated.push(targetId);
            if (pendingOnce) {
              pendingOnce = false;
              return {
                projectId: targetId,
                state: "pending",
                reason: "activationIncomplete",
                activationId: "act-1",
              };
            }
            worktreePhase = "ready";
            return { projectId: targetId, state: "ready", serviceGeneration: "wt-gen" };
          }
          sent.push({ method, projectId: String(context?.projectId ?? "") });
          return {
            admissionState: "accepted",
            commandId,
            method,
            target: { threadId: "wt-thread" },
            nativeRequestId: commandId,
          };
        },
      },
    };
  };
  const services = createHostReadServices(undefined, options(factory));
  try {
    await until(services);
    const opening = services.reads!.selectSession({
      projectId: "alias",
      threadId: "wt-thread",
      persisted: true,
    });
    if (!original) {
      if (early) await vi.waitFor(() => expect(failRead).toBeDefined());
      else await opening;
      const controller = new AbortController();
      const dispatch = vi.fn();
      const requestId = crypto.randomUUID();
      const release = services.writes!.stageSend!(
        "alias",
        "wt-thread",
        requestId,
        dispatch,
        controller.signal,
      );
      try {
        const send = services.writes!.route("send", {
          projectId: "alias",
          threadId: "wt-thread",
          text: "hello worktree",
          requestId,
        });
        if (early) {
          if (scenario === "cancel") controller.abort();
          const code = scenario === "cancel" ? "RESOURCE_BUSY" : scenario;
          failRead(Object.assign(new Error(code), { code }));
          void opening.catch(() => {});
        }
        if (scenario === "cancel" || scenario === "UNAUTHORIZED") {
          await expect(send).rejects.toMatchObject(
            scenario === "cancel" ? { name: "AbortError" } : { code: scenario },
          );
          expect(activated).toEqual([]);
        } else if (scenario === "nativeTaskAgent" || scenario === "readOnly") {
          if (scenario === "readOnly")
            await expect(send).rejects.toMatchObject({ code: "RESYNC_REQUIRED" });
          else await expect(send).rejects.toThrow();
        } else {
          await send;
          expect(activated).toEqual(["worktree-canonical"]);
          expect(sent).toEqual([{ method: "session.send", projectId: "worktree-canonical" }]);
          expect(dispatch).toHaveBeenCalledExactlyOnceWith(["prior"]);
          return;
        }
        expect(sent).toEqual([]);
        expect(dispatch).not.toHaveBeenCalled();
        return;
      } finally {
        release();
      }
    }
    await opening;
    // connect 预热遇到 pending 不应暴露“消息尚未提交，草稿已保留”。
    const connectError = await services
      .writes!.route("connect", { projectId: "alias", threadId: "wt-thread" })
      .catch((error: unknown) => error);
    expect(connectError).toMatchObject({
      code: "ACTIVATION_PENDING",
      activationState: "pending",
      activationReason: "activationIncomplete",
      activationId: "act-1",
      message: "项目仍在启动中，请稍后重试。",
    });
    expect(activated).toEqual(["worktree-canonical"]);

    // 真实发送必须唤醒工作树对应的执行项目（worktree-canonical），而不是逻辑主项目（canonical）。
    const before = shellReads;
    const target = { projectId: "alias", threadId: "wt-thread" };
    await Promise.all([
      services.writes!.route("connect", target),
      services.writes!.route("connect", target),
      services.writes!.route("send", {
        projectId: "alias",
        threadId: "wt-thread",
        text: "hello worktree",
        requestId: crypto.randomUUID(),
      }),
    ]);
    expect(shellReads - before).toBe(1);
    expect(activated).toEqual(["worktree-canonical", "worktree-canonical"]);
    expect(sent).toEqual([{ method: "session.send", projectId: "worktree-canonical" }]);
  } finally {
    page.dispatchEvent(new Event("pagehide"));
    vi.unstubAllGlobals();
  }
}

it("retains loaded Cloud history as stale on disconnect and skips model catalog polling for disconnected Cloud sessions", async () => {
  const cloudId = "cloud-session:source:rec-keep";
  const modelQueries: string[] = [];
  let onEvent: ((event: unknown) => void) | undefined;
  const factory: NonNullable<Parameters<typeof createHostReadServices>[1]["transport"]> = async (
    lifecycle,
  ) => {
    onEvent = lifecycle.onEvent;
    return {
      identity: {
        ...identity,
        hostId: "host",
        hostGeneration: identity.gatewayGeneration,
        persistedHistory: true,
        sessionOpenAuto: true,
        writeMethods: ["project.models", "project.activate"],
        writeLimits: {},
      },
      transport: {
        close() {},
        async request(method, params, context) {
          if (method === "shell.subscribe") {
            return {
              ...identity,
              subscriptionId: "shell-sub",
              sequence: 0,
              snapshot: {
                projects: [
                  { ...project, summaries: { state: "fresh", items: [] } },
                  {
                    ...project,
                    projectId: cloudId,
                    kind: "cloud",
                    logicalProjectId: "canonical",
                    alias: { sourceId: "source", projectId: "rec-keep" },
                    workspace: "cloud://rec-keep",
                    state: "unavailable",
                    serviceGeneration: undefined,
                    summaries: {
                      state: "cached",
                      items: [
                        {
                          ...project.summaries.items[0],
                          cloud: {
                            sessionId: "rec-keep",
                            connected: false,
                            connectionState: "disconnected",
                            error: "Cloud 尚未连接",
                          },
                        },
                      ],
                    },
                  },
                ],
                navigation: [navigation],
              },
            };
          }
          if (method === "session.open") {
            expect(context?.projectId).toBe(cloudId);
            expect(params.mode).toBe("auto");
            return {
              ...identity,
              projectId: cloudId,
              serviceGeneration: "cloud-gen-1",
              threadId: "thread",
              view: "conversation",
              snapshot: {
                ...observation,
                thread: {
                  ...observation.thread,
                  desktop: {
                    archived: false,
                    queue: { revision: 1, items: [] },
                    interactionRevision: 3,
                    interactions: [],
                  },
                },
              },
            };
          }
          return { closed: true };
        },
        async write(method, _params, context) {
          if (method === "project.models") {
            modelQueries.push(String(context?.projectId ?? ""));
            return { models: [], profiles: [] };
          }
          return {};
        },
      },
    };
  };
  const services = createHostReadServices(undefined, options(factory));
  await until(services);
  // 后台模型目录刷新不得轮询未连接的 Cloud 会话。
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(modelQueries).not.toContain(cloudId);

  await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
  const loaded = (await services.snapshot()).projects[0].state.threads.thread;
  expect(loaded?.id).toBe("thread");

  // 远端断线后，已读正文应保留并标记 staleHistory，不清空界面。
  onEvent?.({
    ...identity,
    event: "session.invalidated",
    subscriptionId: identity.subscriptionId,
    sequence: 1,
    projectId: cloudId,
    serviceGeneration: "cloud-gen-1",
    threadId: "thread",
    view: "conversation",
    error: { code: "RESYNC_REQUIRED", message: "closed" },
  });
  const afterDisconnectSnap = (await services.snapshot()).projects[0];
  const afterDisconnect = afterDisconnectSnap.state.threads.thread;
  expect(afterDisconnect?.id).toBe("thread");
  expect(afterDisconnect?.staleHistory).toBe(true);
  // 断线后的 stale 正文必须保留可读，但不得继续投影陈旧的队列与交互控件。
  expect(afterDisconnectSnap.state.queues?.thread).toBeUndefined();
  expect(afterDisconnectSnap.state.interactions?.thread).toBeUndefined();
});

it("keeps queue projection during transient Host WebSocket reconnect on the same generation", async () => {
  let onClose: (() => void) | undefined;
  let connectCount = 0;
  let releaseReconnect: (() => void) | undefined;
  const factory: NonNullable<Parameters<typeof createHostReadServices>[1]["transport"]> = async (
    lifecycle,
  ) => {
    connectCount += 1;
    if (connectCount > 1) {
      await new Promise<void>((resolve) => {
        releaseReconnect = resolve;
      });
    }
    onClose = lifecycle.onClose;
    return {
      identity: {
        ...identity,
        hostId: "host",
        hostGeneration: identity.gatewayGeneration,
        persistedHistory: true,
        sessionOpenAuto: true,
        writeMethods: ["project.models", "project.activate"],
        writeLimits: {},
      },
      transport: {
        close() {},
        async request(method) {
          if (method === "shell.subscribe") {
            return {
              ...identity,
              subscriptionId: `shell-sub-${connectCount}`,
              sequence: 0,
              snapshot: {
                projects: [project],
                navigation: [navigation],
              },
            };
          }
          if (method === "session.open") {
            return {
              ...identity,
              projectId: project.projectId,
              serviceGeneration: project.serviceGeneration,
              threadId: "thread",
              view: "conversation",
              snapshot: {
                ...observation,
                thread: {
                  ...observation.thread,
                  desktop: {
                    archived: false,
                    queue: {
                      revision: 2,
                      paused: true,
                      items: [
                        { id: "q1", status: "pending", input: [{ type: "text", text: "1" }] },
                      ],
                    },
                  },
                },
              },
            };
          }
          return { closed: true };
        },
        async write() {
          return {};
        },
      },
    };
  };
  const services = createHostReadServices(undefined, options(factory));
  try {
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    const connectedSnap = (await services.snapshot()).projects[0];
    expect(connectedSnap.state.connected).toBe(true);
    expect(connectedSnap.state.queues?.thread?.revision).toBe(2);

    // 模拟 Host WebSocket 瞬断重连：connected=false 禁用编辑保存，但同代际队列投影保留，不误报外部冲突。
    onClose?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reconnectingSnap = (await services.snapshot()).projects[0];
    expect(reconnectingSnap.state.connected).toBe(false);
    expect(reconnectingSnap.state.queues?.thread?.revision).toBe(2);
    expect(reconnectingSnap.state.queues?.thread?.paused).toBe(true);
  } finally {
    releaseReconnect?.();
  }
});

it("suppresses stale queues and interactions on same-generation cached display preview until fresh baseline arrives", async () => {
  let openCalls = 0;
  let releaseSecondOpen: (() => void) | undefined;
  const secondOpen = new Promise<void>((resolve) => {
    releaseSecondOpen = resolve;
  });
  const factory: NonNullable<
    Parameters<typeof createHostReadServices>[1]["transport"]
  > = async () => ({
    identity: {
      ...identity,
      hostId: "host",
      hostGeneration: identity.gatewayGeneration,
      persistedHistory: true,
    },
    transport: {
      close() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === "shell.subscribe") {
          return {
            ...identity,
            subscriptionId: "shell-cache-1",
            sequence: 0,
            snapshot: {
              projects: [
                {
                  ...project,
                  summaries: {
                    state: "fresh",
                    items: [
                      { id: "thread-a", desktop: { archived: false } },
                      { id: "thread-b", desktop: { archived: false } },
                    ],
                  },
                },
              ],
              navigation: [navigation],
            },
          };
        }
        if (method === "session.open") {
          const threadId = String(params.threadId);
          openCalls += 1;
          if (threadId === "thread-a" && openCalls > 2) await secondOpen;
          return {
            ...identity,
            subscriptionId: `sub-${openCalls}`,
            sequence: 0,
            projectId: project.projectId,
            serviceGeneration: project.serviceGeneration,
            threadId,
            view: "conversation",
            snapshot: {
              ...observation,
              thread: {
                ...observation.thread,
                id: threadId,
                sessionId: threadId,
                desktop: {
                  archived: false,
                  ...(threadId === "thread-a" && openCalls === 1
                    ? {
                        queue: {
                          revision: 3,
                          paused: false,
                          items: [
                            { id: "q1", status: "pending", input: [{ type: "text", text: "old" }] },
                          ],
                        },
                        interactions: [
                          {
                            threadId: "thread-a",
                            requestId: "approval-1",
                            turnId: "latest-turn",
                            kind: "approval",
                            status: "pending",
                            argumentsDigest: "a".repeat(64),
                          },
                        ],
                        interactionRevision: 4,
                      }
                    : {}),
                },
              },
            },
          };
        }
        return { closed: true };
      },
      async write() {
        return {};
      },
    },
  });
  const services = createHostReadServices(undefined, options(factory));
  try {
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread-a" });
    const initial = (await services.snapshot()).projects[0];
    expect(initial.state.queues?.["thread-a"]?.revision).toBe(3);
    expect(initial.state.interactions?.["thread-a"]?.data).toHaveLength(1);

    // 切去 thread-b，再切回 thread-a（第二次 open 挂起以观察同步展示缓存态）
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread-b" });
    expect(services.reads!.hasCachedSession?.({ projectId: "alias", threadId: "thread-a" })).toBe(
      true,
    );
    const revisit = services.reads!.selectSession({ projectId: "alias", threadId: "thread-a" });
    const cachedSnap = (await services.snapshot()).projects[0];
    // 同步命中纯历史展示缓存：正文立即存在且绝不复活旧队列或旧审批交互。
    expect(cachedSnap.state.threads["thread-a"]).toBeDefined();
    expect(cachedSnap.state.queues?.["thread-a"]).toBeUndefined();
    expect(cachedSnap.state.interactions?.["thread-a"]).toBeUndefined();

    releaseSecondOpen?.();
    await revisit;
  } finally {
    releaseSecondOpen?.();
    disposeHostReadServices(services);
  }
});

it("synchronously hits cached persisted history on revisit without flashing loading", async () => {
  let persistedCalls = 0;
  let releaseRevisit: (() => void) | undefined;
  const holdRevisit = new Promise<void>((resolve) => {
    releaseRevisit = resolve;
  });
  const factory: NonNullable<
    Parameters<typeof createHostReadServices>[1]["transport"]
  > = async () => ({
    identity: {
      ...identity,
      hostId: "host",
      hostGeneration: identity.gatewayGeneration,
      persistedHistory: true,
    },
    transport: {
      close() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === "shell.subscribe") {
          return {
            ...identity,
            subscriptionId: "shell-persisted-1",
            sequence: 0,
            snapshot: {
              projects: [
                {
                  ...project,
                  state: "stopped",
                  serviceGeneration: undefined,
                  summaries: {
                    state: "fresh",
                    items: [
                      { id: "t1", desktop: { archived: false } },
                      { id: "t2", desktop: { archived: false } },
                    ],
                  },
                },
              ],
              navigation: [navigation],
            },
          };
        }
        if (method === "session.openPersisted") {
          const threadId = String(params.threadId);
          persistedCalls += 1;
          if (threadId === "t1" && persistedCalls > 2) await holdRevisit;
          return {
            ...identity,
            subscriptionId: `sub-${persistedCalls}`,
            sequence: 0,
            projectId: project.projectId,
            serviceGeneration: `persisted:${threadId}`,
            threadId,
            view: "conversation",
            access: { kind: "persisted", readOnly: true, snapshotId: `snap-${threadId}` },
            snapshot: {
              ...observation,
              thread: { ...observation.thread, id: threadId, sessionId: threadId },
            },
          };
        }
        return { closed: true };
      },
      async write() {
        return {};
      },
    },
  });
  const services = createHostReadServices(undefined, options(factory));
  try {
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "t1", persisted: true });
    await services.reads!.selectSession({ projectId: "alias", threadId: "t2", persisted: true });
    expect(services.reads!.hasCachedSession?.({ projectId: "alias", threadId: "t1" })).toBe(true);
    const revisit = services.reads!.selectSession({
      projectId: "alias",
      threadId: "t1",
      persisted: true,
    });
    const immediate = (await services.snapshot()).projects[0];
    expect(immediate.state.threads.t1).toBeDefined();
    expect(immediate.conversationReads?.t1?.state).toBe("stale");
    releaseRevisit?.();
    await revisit;
  } finally {
    releaseRevisit?.();
    disposeHostReadServices(services);
  }
});

it("applies async loadSession cache hit while Host open is in flight and rejects late A->B->A cache", async () => {
  const opens: { threadId: string; resolve: () => void }[] = [];
  const loadResolvers: { threadId: string; resolve: (value: SessionRead | undefined) => void }[] =
    [];
  const factory: NonNullable<
    Parameters<typeof createHostReadServices>[1]["transport"]
  > = async () => ({
    identity: {
      ...identity,
      hostId: "host",
      hostGeneration: identity.gatewayGeneration,
    },
    transport: {
      close() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === "shell.subscribe") {
          return {
            ...identity,
            subscriptionId: "shell-async-1",
            sequence: 0,
            snapshot: {
              projects: [
                {
                  ...project,
                  summaries: {
                    state: "fresh",
                    items: [
                      { id: "thread-a", desktop: { archived: false } },
                      { id: "thread-b", desktop: { archived: false } },
                    ],
                  },
                },
              ],
              navigation: [navigation],
            },
          };
        }
        if (method === "session.open") {
          const threadId = String(params.threadId);
          await new Promise<void>((resolve) => {
            opens.push({ threadId, resolve });
          });
          return {
            ...identity,
            subscriptionId: `sub-${threadId}-${opens.length}`,
            sequence: 0,
            projectId: project.projectId,
            serviceGeneration: project.serviceGeneration!,
            threadId,
            view: "conversation",
            snapshot: {
              ...observation,
              thread: {
                ...observation.thread,
                id: threadId,
                sessionId: threadId,
                turns: [
                  {
                    id: `turn-${threadId}`,
                    status: "completed",
                    items: [
                      { id: `live-${threadId}`, type: "agentMessage", text: `live-${threadId}` },
                    ],
                  },
                ],
              },
            },
          };
        }
        return { closed: true };
      },
      async write() {
        return {};
      },
    },
  });
  const cache: NonNullable<HostClientOptions["cache"]> = {
    loadSession(target) {
      return new Promise((resolve) => {
        loadResolvers.push({ threadId: target.threadId, resolve });
      });
    },
  };
  const services = createHostReadServices(undefined, { ...options(factory), cache });
  try {
    await until(services);
    // 1. 正常就绪连接下冷选 thread-a：Host open 挂起，异步 loadSession 命中后必须渲染为 stale 而非被丢弃。
    const firstOpenA = services.reads!.selectSession({ projectId: "alias", threadId: "thread-a" });
    expect(loadResolvers).toHaveLength(1);
    const cachedA: SessionRead = {
      ...identity,
      subscriptionId: "cached-a-1",
      sequence: 0,
      projectId: project.projectId,
      serviceGeneration: project.serviceGeneration!,
      threadId: "thread-a",
      view: "conversation",
      snapshot: {
        ...observation,
        thread: {
          ...observation.thread,
          id: "thread-a",
          sessionId: "thread-a",
          turns: [
            {
              id: "turn-a",
              status: "completed",
              items: [{ id: "cached-item-a1", type: "agentMessage", text: "cached-a-v1" }],
            },
          ],
        },
      },
    };
    loadResolvers[0].resolve(cachedA);
    await Promise.resolve();
    await Promise.resolve();
    const afterAsyncHit = (await services.snapshot()).projects[0];
    expect(afterAsyncHit.conversationReads?.["thread-a"]?.state).toBe("stale");
    expect(afterAsyncHit.state.threads["thread-a"]?.turns[0]?.items[0]?.text).toBe("cached-a-v1");

    // 2. A -> B -> A 竞态：先切到 B，再切回 A；让第二次 A 的 loadSession 返回新缓存，再迟到返回第一次 B/A 的 loadSession。
    const openB = services.reads!.selectSession({ projectId: "alias", threadId: "thread-b" });
    const secondOpenA = services.reads!.selectSession({ projectId: "alias", threadId: "thread-a" });
    expect(loadResolvers).toHaveLength(3);
    loadResolvers[2].resolve({
      ...cachedA,
      snapshot: {
        ...observation,
        thread: {
          ...observation.thread,
          id: "thread-a",
          sessionId: "thread-a",
          turns: [
            {
              id: "turn-a",
              status: "completed",
              items: [{ id: "cached-item-a2", type: "agentMessage", text: "cached-a-v2" }],
            },
          ],
        },
      },
    });
    // 迟到的 B 异步缓存到达，绝不能覆盖当前 A
    loadResolvers[1].resolve({
      ...cachedA,
      threadId: "thread-b",
      snapshot: {
        ...observation,
        thread: {
          ...observation.thread,
          id: "thread-b",
          sessionId: "thread-b",
          turns: [
            {
              id: "turn-b",
              status: "completed",
              items: [{ id: "cached-item-b", type: "agentMessage", text: "stale-b" }],
            },
          ],
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    const afterRace = (await services.snapshot()).projects[0];
    expect(afterRace.state.threads["thread-a"]?.turns[0]?.items[0]?.text).toBe("cached-a-v2");
    expect(afterRace.state.threads["thread-b"]).toBeUndefined();

    for (const pending of opens) pending.resolve();
    await Promise.allSettled([firstOpenA, openB, secondOpenA]);
  } finally {
    for (const pending of opens) pending.resolve();
    disposeHostReadServices(services);
  }
});

it("keeps previous thread body intact during holdPrevious cold switch without publishing empty threads", async () => {
  let releaseOpenB: (() => void) | undefined;
  const factory: NonNullable<
    Parameters<typeof createHostReadServices>[1]["transport"]
  > = async () => ({
    identity: {
      ...identity,
      hostId: "host",
      hostGeneration: identity.gatewayGeneration,
    },
    transport: {
      close() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === "shell.subscribe") {
          return {
            ...identity,
            subscriptionId: "shell-async-1",
            sequence: 0,
            snapshot: {
              projects: [
                {
                  ...project,
                  summaries: {
                    state: "fresh",
                    items: [
                      { id: "thread-a", desktop: { archived: false } },
                      { id: "thread-b", desktop: { archived: false } },
                    ],
                  },
                },
              ],
              navigation: [navigation],
            },
          };
        }
        if (method === "session.open") {
          const threadId = String(params.threadId);
          if (threadId === "thread-b") {
            await new Promise<void>((resolve) => {
              releaseOpenB = resolve;
            });
          }
          return {
            ...identity,
            subscriptionId: `sub-${threadId}`,
            sequence: 0,
            projectId: project.projectId,
            serviceGeneration: project.serviceGeneration!,
            threadId,
            view: "conversation",
            snapshot: {
              ...observation,
              thread: {
                ...observation.thread,
                id: threadId,
                sessionId: threadId,
                turns: [
                  {
                    id: `turn-${threadId}`,
                    status: "completed",
                    items: [
                      { id: `item-${threadId}`, type: "agentMessage", text: `body-${threadId}` },
                    ],
                  },
                ],
              },
            },
          };
        }
        return { closed: true };
      },
      async write() {
        return {};
      },
    },
  });
  const services = createHostReadServices(undefined, options(factory));
  const seenThreadKeyLists: string[][] = [];
  const unsub = services.onState((snap) => {
    const keys = Object.keys(snap.projects[0]?.state?.threads ?? {});
    seenThreadKeyLists.push(keys);
  });
  try {
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread-a" });
    seenThreadKeyLists.length = 0;

    // 带 holdPrevious 冷切到 thread-b：在 B 未到达前 threads 必须保持 ["thread-a"]，绝不出现 []
    const openingB = services.reads!.selectSession({
      projectId: "alias",
      threadId: "thread-b",
      holdPrevious: true,
    });
    await Promise.resolve();
    const duringHold = (await services.snapshot()).projects[0];
    expect(Object.keys(duringHold.state.threads)).toEqual(["thread-a"]);
    expect(duringHold.state.threads["thread-a"]?.turns[0]?.items[0]?.text).toBe("body-thread-a");
    expect(seenThreadKeyLists.some((keys) => keys.length === 0)).toBe(false);

    releaseOpenB?.();
    await openingB;
    const afterSwitch = (await services.snapshot()).projects[0];
    expect(Object.keys(afterSwitch.state.threads)).toEqual(["thread-b"]);
    expect(afterSwitch.state.threads["thread-b"]?.turns[0]?.items[0]?.text).toBe("body-thread-b");
    expect(seenThreadKeyLists.some((keys) => keys.length === 0)).toBe(false);
  } finally {
    unsub();
    releaseOpenB?.();
    disposeHostReadServices(services);
  }
});

it("preserves mid-thread reading anchor, loaded page, and cursor ownership on A -> B -> A when B resolves last", async () => {
  let releaseOpenB: (() => void) | undefined;
  let openCount = 0;
  const factory: NonNullable<
    Parameters<typeof createHostReadServices>[1]["transport"]
  > = async () => ({
    identity: {
      ...identity,
      hostId: "host",
      hostGeneration: identity.gatewayGeneration,
    },
    transport: {
      close() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === "shell.subscribe") {
          return {
            ...identity,
            subscriptionId: "shell-async-1",
            sequence: 0,
            snapshot: {
              projects: [
                {
                  ...project,
                  summaries: {
                    state: "fresh",
                    items: [
                      { id: "thread-a", desktop: { archived: false } },
                      { id: "thread-b", desktop: { archived: false } },
                    ],
                  },
                },
              ],
              navigation: [navigation],
            },
          };
        }
        if (method === "session.open") {
          const threadId = String(params.threadId);
          openCount += 1;
          if (threadId === "thread-b") {
            await new Promise<void>((resolve) => {
              releaseOpenB = resolve;
            });
          }
          return {
            ...identity,
            subscriptionId: `sub-${threadId}-${openCount}`,
            sequence: 0,
            projectId: project.projectId,
            serviceGeneration: project.serviceGeneration!,
            threadId,
            view: "conversation",
            snapshot: {
              ...observation,
              history: {
                snapshotId: `snap-${threadId}`,
                nextCursor: `${threadId}-page-1`,
                complete: false,
              },
              thread: {
                ...observation.thread,
                id: threadId,
                sessionId: threadId,
                turns: [
                  {
                    id: `latest-${threadId}`,
                    status: "completed",
                    items: [
                      {
                        id: `latest-item-${threadId}`,
                        type: "agentMessage",
                        text: `latest-${threadId}`,
                      },
                    ],
                  },
                ],
              },
            },
          };
        }
        if (method === "session.history") {
          const threadId = String(params.threadId);
          const cursor = String(params.cursor);
          const pageIndex = Number(cursor.split("-").at(-1));
          return {
            ...identity,
            subscriptionId: String(params.subscriptionId),
            sequence: 0,
            projectId: project.projectId,
            serviceGeneration: project.serviceGeneration!,
            threadId,
            view: "conversation",
            page: {
              snapshotId: `snap-${threadId}`,
              complete: pageIndex >= 2,
              nextCursor: pageIndex >= 2 ? null : `${threadId}-page-${pageIndex + 1}`,
              data: [
                {
                  ...entry,
                  sourceThreadId: threadId,
                  sourceTurnId: `${threadId}-older-${pageIndex}`,
                  sourceItemId: `${threadId}-item-${pageIndex}`,
                  turn: { id: `${threadId}-older-${pageIndex}`, status: "completed" },
                  item: {
                    id: `${threadId}-item-${pageIndex}`,
                    type: "agentMessage",
                    text: `older-${threadId}-${pageIndex}`,
                  },
                },
              ],
            },
          };
        }
        return { closed: true };
      },
      async write() {
        return {};
      },
    },
  });
  const services = createHostReadServices(undefined, options(factory));
  try {
    await until(services);
    const reads = services.reads!;
    // 1. 打开 A，翻一页旧历史并钉住阅读锚点
    await reads.selectSession({ projectId: "alias", threadId: "thread-a" });
    await reads.loadOlder();
    const initialA = (await services.snapshot()).projects[0].state.threads["thread-a"];
    const genA = initialA.displayHistory.viewGeneration;
    await reads.retain(
      "viewport",
      1,
      { turnId: "thread-a-older-1", itemId: "thread-a-item-1" },
      genA,
    );

    // 2. A -> B（B 挂起）-> A（A 立即完成），最后才放行迟到的 B
    const slowB = reads.selectSession({ projectId: "alias", threadId: "thread-b" });
    await reads.selectSession({ projectId: "alias", threadId: "thread-a" });
    releaseOpenB?.();
    await slowB;

    // 3. 验证最终正文、已加载旧页与游标归属均属于 A，且继续翻页仍沿着 A 的游标前进
    const afterA = (await services.snapshot()).projects[0].state.threads["thread-a"];
    expect(afterA).toBeDefined();
    expect((await services.snapshot()).projects[0].state.threads["thread-b"]).toBeUndefined();
    const itemIds = afterA.turns.flatMap((turn: { items: { id: string }[] }) =>
      turn.items.map((item) => item.id),
    );
    expect(itemIds).toContain("thread-a-item-1");
    expect(itemIds).toContain("latest-item-thread-a");
    expect(afterA.displayHistory.viewGeneration).not.toBe(genA);
    expect(afterA.displayHistory.complete).toBe(false);
    expect(
      await reads.ensureAnchor(
        "viewport",
        1,
        { turnId: "thread-a-older-1", itemId: "thread-a-item-1" },
        afterA.displayHistory.viewGeneration,
      ),
    ).toBe("ready");

    await reads.loadOlder();
    const afterNextPage = (await services.snapshot()).projects[0].state.threads["thread-a"];
    const finalIds = afterNextPage.turns.flatMap((turn: { items: { id: string }[] }) =>
      turn.items.map((item) => item.id),
    );
    expect(finalIds).toContain("thread-a-item-2");
    expect(finalIds).toContain("thread-a-item-1");
    expect(afterNextPage.displayHistory.complete).toBe(true);
  } finally {
    releaseOpenB?.();
    disposeHostReadServices(services);
  }
});

it("does not let a late loadSession cache hit clear an authoritative Host open error", async () => {
  let resolveCache!: (value: SessionRead | undefined) => void;
  const factory: NonNullable<
    Parameters<typeof createHostReadServices>[1]["transport"]
  > = async () => ({
    identity: {
      ...identity,
      hostId: "host",
      hostGeneration: identity.gatewayGeneration,
      persistedHistory: true,
    },
    transport: {
      close() {},
      async request(method: string) {
        if (method === "shell.subscribe") {
          return {
            ...identity,
            subscriptionId: "shell-err-1",
            sequence: 0,
            snapshot: {
              projects: [
                {
                  ...project,
                  state: "stopped",
                  serviceGeneration: undefined,
                  summaries: {
                    state: "fresh",
                    items: [{ id: "thread-gone", desktop: { archived: false } }],
                  },
                },
              ],
              navigation: [navigation],
            },
          };
        }
        if (method === "session.openPersisted") {
          throw Object.assign(new Error("persisted history unavailable"), {
            code: "PERSISTED_HISTORY_UNAVAILABLE",
          });
        }
        return { closed: true };
      },
      async write() {
        return {};
      },
    },
  });
  const cache: NonNullable<HostClientOptions["cache"]> = {
    loadSession() {
      return new Promise((resolve) => {
        resolveCache = resolve;
      });
    },
  };
  const services = createHostReadServices(undefined, { ...options(factory), cache });
  try {
    await until(services);
    await expect(
      services.reads!.selectSession({
        projectId: "alias",
        threadId: "thread-gone",
        persisted: true,
      }),
    ).rejects.toThrow("persisted history unavailable");

    const afterError = (await services.snapshot()).projects[0];
    expect(afterError.conversationReads?.["thread-gone"]?.state).toBe("unavailable");
    expect(afterError.observationErrors?.["thread-gone"]?.code).toBe(
      "PERSISTED_HISTORY_UNAVAILABLE",
    );
    expect(afterError.state.threads["thread-gone"]).toBeUndefined();

    // 迟到的异步 IDB 缓存到达：绝不能清除权威错误，也不得复活已删除/不可用会话的旧正文。
    resolveCache({
      ...identity,
      subscriptionId: "stale-sub",
      sequence: 0,
      projectId: project.projectId,
      serviceGeneration: "persisted:snap-gone",
      threadId: "thread-gone",
      view: "conversation",
      snapshot: {
        ...observation,
        thread: {
          ...observation.thread,
          id: "thread-gone",
          sessionId: "thread-gone",
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    const afterLateCache = (await services.snapshot()).projects[0];
    expect(afterLateCache.conversationReads?.["thread-gone"]?.state).toBe("unavailable");
    expect(afterLateCache.observationErrors?.["thread-gone"]?.code).toBe(
      "PERSISTED_HISTORY_UNAVAILABLE",
    );
    expect(afterLateCache.state.threads["thread-gone"]).toBeUndefined();
  } finally {
    disposeHostReadServices(services);
  }
});

it("refreshes a persisted session opened during stopping once shell transitions to stopped on the same generation", async () => {
  let shellSubscribes = 0;
  let openRequests = 0;
  let sendEvent: ((event: unknown) => void) | undefined;
  let projectState: "stopping" | "stopped" = "stopping";
  const factory: NonNullable<Parameters<typeof createHostReadServices>[1]["transport"]> = async (
    lifecycle,
  ) => {
    sendEvent = lifecycle.onEvent;
    return {
      identity: {
        ...identity,
        hostId: "host",
        hostGeneration: identity.gatewayGeneration,
        persistedHistory: true,
      },
      transport: {
        close() {},
        async request(method: string, params: Record<string, unknown>) {
          if (method === "shell.subscribe") {
            shellSubscribes += 1;
            return {
              ...identity,
              subscriptionId: "shell-stop-1",
              sequence: 0,
              snapshot: {
                projects: [
                  {
                    ...project,
                    state: projectState,
                    serviceGeneration: "core-gen",
                    summaries: {
                      state: "fresh",
                      items: [{ id: "thread-a", desktop: { archived: false } }],
                    },
                  },
                ],
                navigation: [navigation],
              },
            };
          }
          if (method === "session.openPersisted") {
            openRequests += 1;
            const version = projectState === "stopped" ? "V2" : "V1";
            return {
              ...identity,
              subscriptionId: `sub-${openRequests}`,
              sequence: 0,
              projectId: project.projectId,
              serviceGeneration: "core-gen",
              threadId: String(params.threadId),
              view: "conversation",
              access: { kind: "persisted", readOnly: true, snapshotId: `snap-${version}` },
              snapshot: {
                ...observation,
                thread: {
                  ...observation.thread,
                  id: String(params.threadId),
                  sessionId: String(params.threadId),
                  turns: [
                    {
                      id: `turn-${version}`,
                      status: "completed",
                      items: [{ id: `item-${version}`, type: "agentMessage", text: version }],
                    },
                  ],
                },
              },
            };
          }
          if (method === "session.open") {
            throw new Error("must not wake Core with live session.open when stopped");
          }
          return { closed: true };
        },
        async write() {
          return {};
        },
      },
    };
  };
  const services = createHostReadServices(undefined, options(factory));
  try {
    await until(services);
    await services.reads!.selectSession({
      projectId: "alias",
      threadId: "thread-a",
      persisted: true,
    });
    const duringStopping = (await services.snapshot()).projects[0];
    expect(shellSubscribes).toBe(1);
    expect(openRequests).toBe(1);
    expect(duringStopping.state.threads["thread-a"]?.turns[0]?.items[0]?.text).toBe("V1");

    // 合法同代际 shell.updated 增量（含 navigation）：无需重新订阅目录、切会话或唤醒 Core，必须重读一次并刷新到 V2。
    projectState = "stopped";
    sendEvent?.({
      ...identity,
      subscriptionId: "shell-stop-1",
      event: "shell.updated",
      sequence: 1,
      delta: {
        projects: {
          upsert: [
            {
              ...project,
              state: "stopped",
              serviceGeneration: "core-gen",
              summaries: {
                state: "fresh",
                items: [{ id: "thread-a", desktop: { archived: false } }],
              },
            },
          ],
          remove: [],
        },
        navigation: { upsert: [], remove: [] },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const afterStopped = (await services.snapshot()).projects[0];
    expect(shellSubscribes).toBe(1);
    expect(openRequests).toBe(2);
    expect(afterStopped.conversationReads?.["thread-a"]?.state).toBe("fresh");
    expect(afterStopped.state.threads["thread-a"]?.turns[0]?.items[0]?.text).toBe("V2");
  } finally {
    disposeHostReadServices(services);
  }
});

it("discards in-flight stopping open when valid stopped delta arrives before V1 resolves", async () => {
  let shellSubscribes = 0;
  let openRequests = 0;
  let releaseFirstOpen!: () => void;
  let sendEvent: ((event: unknown) => void) | undefined;
  let projectState: "stopping" | "stopped" = "stopping";
  const closedSubscriptions: string[] = [];
  const factory: NonNullable<Parameters<typeof createHostReadServices>[1]["transport"]> = async (
    lifecycle,
  ) => {
    sendEvent = lifecycle.onEvent;
    return {
      identity: {
        ...identity,
        hostId: "host",
        hostGeneration: identity.gatewayGeneration,
        persistedHistory: true,
      },
      transport: {
        close() {},
        async request(method: string, params: Record<string, unknown>) {
          if (method === "shell.subscribe") {
            shellSubscribes += 1;
            return {
              ...identity,
              subscriptionId: "shell-inflight-1",
              sequence: 0,
              snapshot: {
                projects: [
                  {
                    ...project,
                    state: projectState,
                    serviceGeneration: "core-gen",
                    summaries: {
                      state: "fresh",
                      items: [{ id: "thread-a", desktop: { archived: false } }],
                    },
                  },
                ],
                navigation: [navigation],
              },
            };
          }
          if (method === "session.openPersisted") {
            const reqNum = ++openRequests;
            if (reqNum === 1) {
              await new Promise<void>((resolve) => {
                releaseFirstOpen = resolve;
              });
            }
            const version = reqNum === 1 ? "V1" : "V2";
            return {
              ...identity,
              subscriptionId: `sub-${version}`,
              sequence: 0,
              projectId: project.projectId,
              serviceGeneration: "core-gen",
              threadId: String(params.threadId),
              view: "conversation",
              access: { kind: "persisted", readOnly: true, snapshotId: `snap-${version}` },
              snapshot: {
                ...observation,
                thread: {
                  ...observation.thread,
                  id: String(params.threadId),
                  sessionId: String(params.threadId),
                  turns: [
                    {
                      id: `turn-${version}`,
                      status: "completed",
                      items: [{ id: `item-${version}`, type: "agentMessage", text: version }],
                    },
                  ],
                },
              },
            };
          }
          if (method === "subscription.close") {
            closedSubscriptions.push(String(params.subscriptionId));
            return { closed: true };
          }
          return { closed: true };
        },
        async write() {
          return {};
        },
      },
    };
  };
  const services = createHostReadServices(undefined, options(factory));
  try {
    await until(services);
    // 1. stopping 期间发起第一次打开（V1 响应挂起在途）
    const firstOpen = services.reads!.selectSession({
      projectId: "alias",
      threadId: "thread-a",
      persisted: true,
    });
    expect(openRequests).toBe(1);

    // 2. 在 V1 返回之前，合法同代际 stopped 增量先到达 -> 必须发起独立第二次打开获取 V2
    projectState = "stopped";
    sendEvent?.({
      ...identity,
      subscriptionId: "shell-inflight-1",
      event: "shell.updated",
      sequence: 1,
      delta: {
        projects: {
          upsert: [
            {
              ...project,
              state: "stopped",
              serviceGeneration: "core-gen",
              summaries: {
                state: "fresh",
                items: [{ id: "thread-a", desktop: { archived: false } }],
              },
            },
          ],
          remove: [],
        },
        navigation: { upsert: [], remove: [] },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shellSubscribes).toBe(1);
    expect(openRequests).toBe(2);

    // 3. 此时放行迟到的 V1 响应：必须被丢弃并关闭订阅，终态保持 fresh + V2
    releaseFirstOpen();
    await firstOpen;
    await new Promise((resolve) => setTimeout(resolve, 10));

    const finalProj = (await services.snapshot()).projects[0];
    expect(closedSubscriptions).toContain("sub-V1");
    expect(finalProj.conversationReads?.["thread-a"]?.state).toBe("fresh");
    expect(finalProj.state.threads["thread-a"]?.turns[0]?.items[0]?.text).toBe("V2");
  } finally {
    releaseFirstOpen?.();
    disposeHostReadServices(services);
  }
});

it("clears cached body and evicts cache when Host reports PERSISTED_HISTORY_UNAVAILABLE in both stopped and starting states, while preserving stale preview on transient errors", async () => {
  for (const projectState of ["stopped", "starting"] as const) {
    let deletedTargets: { hostId?: string; projectId: string; threadId: string }[] = [];
    let errorCode = "PERSISTED_HISTORY_UNAVAILABLE";
    let releaseOpen!: () => void;
    const cachedGone: SessionRead = {
      ...identity,
      subscriptionId: "cached-gone",
      sequence: 0,
      projectId: project.projectId,
      serviceGeneration: "persisted:snap-gone",
      threadId: "thread-gone",
      view: "conversation",
      snapshot: {
        ...observation,
        thread: {
          ...observation.thread,
          id: "thread-gone",
          sessionId: "thread-gone",
          turns: [
            {
              id: "turn-cached",
              status: "completed",
              items: [{ id: "item-cached", type: "agentMessage", text: "stale cached body" }],
            },
          ],
        },
      },
    };
    const factory: NonNullable<
      Parameters<typeof createHostReadServices>[1]["transport"]
    > = async () => ({
      identity: {
        ...identity,
        hostId: "host",
        hostGeneration: identity.gatewayGeneration,
        persistedHistory: true,
      },
      transport: {
        close() {},
        async request(method: string) {
          if (method === "shell.subscribe") {
            return {
              ...identity,
              subscriptionId: `shell-unavail-${projectState}`,
              sequence: 0,
              snapshot: {
                projects: [
                  {
                    ...project,
                    state: projectState,
                    serviceGeneration: projectState === "starting" ? "core-gen" : undefined,
                    summaries: {
                      state: "fresh",
                      items: [
                        { id: "thread-gone", desktop: { archived: false } },
                        { id: "thread-busy", desktop: { archived: false } },
                      ],
                    },
                  },
                ],
                navigation: [navigation],
              },
            };
          }
          if (method === "session.openPersisted") {
            await new Promise<void>((resolve) => {
              releaseOpen = resolve;
            });
            throw Object.assign(new Error(`host error: ${errorCode}`), { code: errorCode });
          }
          return { closed: true };
        },
        async write() {
          return {};
        },
      },
    });
    const cache: NonNullable<HostClientOptions["cache"]> = {
      peekSession(target) {
        if (target.threadId === "thread-gone" || target.threadId === "thread-busy") {
          return {
            ...cachedGone,
            threadId: target.threadId,
            snapshot: {
              ...cachedGone.snapshot,
              thread: {
                ...(cachedGone.snapshot.thread as Record<string, unknown>),
                id: target.threadId,
                sessionId: target.threadId,
              },
            },
          };
        }
        return undefined;
      },
      deleteSession(target) {
        deletedTargets.push(target);
      },
    };
    const services = createHostReadServices(undefined, { ...options(factory), cache });
    try {
      await until(services);
      // 1. 无论项目处于 stopped 还是 starting，缓存先命中后 Host 报 PERSISTED_HISTORY_UNAVAILABLE -> 拒绝、清空正文并淘汰缓存。
      errorCode = "PERSISTED_HISTORY_UNAVAILABLE";
      const openGone = services.reads!.selectSession({
        projectId: "alias",
        threadId: "thread-gone",
        persisted: true,
      });
      const beforeError = (await services.snapshot()).projects[0];
      expect(beforeError.conversationReads?.["thread-gone"]?.state).toBe("stale");
      expect(beforeError.state.threads["thread-gone"]).toBeDefined();

      releaseOpen();
      await expect(openGone).rejects.toThrow("PERSISTED_HISTORY_UNAVAILABLE");
      const afterGone = (await services.snapshot()).projects[0];
      expect(afterGone.conversationReads?.["thread-gone"]?.state).toBe("unavailable");
      expect(afterGone.observationErrors?.["thread-gone"]?.code).toBe(
        "PERSISTED_HISTORY_UNAVAILABLE",
      );
      expect(afterGone.state.threads["thread-gone"]).toBeUndefined();
      expect(deletedTargets).toEqual([
        { hostId: "host", projectId: project.projectId, threadId: "thread-gone" },
      ]);

      // 2. 缓存先命中，随后 Host 返回瞬时错误 RESOURCE_BUSY -> 仍保留 stale 历史预览且不淘汰缓存。
      deletedTargets = [];
      errorCode = "RESOURCE_BUSY";
      const openBusy = services.reads!.selectSession({
        projectId: "alias",
        threadId: "thread-busy",
        persisted: true,
      });
      releaseOpen();
      if (projectState === "stopped") {
        await expect(openBusy).rejects.toThrow("RESOURCE_BUSY");
      } else {
        await openBusy;
      }
      const afterBusy = (await services.snapshot()).projects[0];
      expect(afterBusy.conversationReads?.["thread-busy"]?.state).toBe("stale");
      expect(afterBusy.state.threads["thread-busy"]).toBeDefined();
      expect(deletedTargets).toEqual([]);
    } finally {
      releaseOpen?.();
      disposeHostReadServices(services);
    }
  }
});

it("watched sessions reuse sanitized display cache immediately on reopen and evict on authoritative unavailable", async () => {
  let watchCount = 0;
  let holdSecondWatch = false;
  let releaseSecondWatch!: () => void;
  let failThirdWatch = false;
  const saved: unknown[] = [];
  const deleted: unknown[] = [];
  const mem = new Map<string, SessionRead>();

  const factory: NonNullable<
    Parameters<typeof createHostReadServices>[1]["transport"]
  > = async () => ({
    identity: {
      ...identity,
      hostId: "host",
      hostGeneration: identity.gatewayGeneration,
    },
    transport: {
      close() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === "shell.subscribe") {
          return {
            ...identity,
            subscriptionId: "shell-watch-cache",
            sequence: 0,
            snapshot: {
              projects: [
                {
                  ...project,
                  state: "ready",
                  serviceGeneration: "core-gen",
                  summaries: {
                    state: "fresh",
                    items: [{ id: "sched-thread", desktop: { archived: false } }],
                  },
                },
              ],
              navigation: [navigation],
            },
          };
        }
        if (method === "session.watch") {
          watchCount += 1;
          if (failThirdWatch) {
            throw Object.assign(new Error("THREAD_NOT_FOUND"), { code: "THREAD_NOT_FOUND" });
          }
          if (holdSecondWatch) {
            await new Promise<void>((resolve) => {
              releaseSecondWatch = resolve;
            });
          }
          const body = watchCount === 1 ? "first-run-body" : "second-run-body";
          return {
            ...identity,
            subscriptionId: `watch-${watchCount}`,
            sequence: 0,
            projectId: project.projectId,
            serviceGeneration: "core-gen",
            threadId: String(params.threadId),
            view: "conversation",
            snapshot: {
              ...observation,
              thread: {
                ...observation.thread,
                id: String(params.threadId),
                sessionId: String(params.threadId),
                turns: [
                  {
                    id: `turn-${watchCount}`,
                    status: "completed",
                    items: [{ id: `item-${watchCount}`, type: "agentMessage", text: body }],
                  },
                ],
              },
            },
          };
        }
        return { closed: true };
      },
      async write() {
        return {};
      },
    },
  });

  const cache: HostReadCache = {
    peekSession(target) {
      return mem.get(`${target.projectId}:${target.threadId}`);
    },
    saveSession(session) {
      saved.push(session);
      mem.set(`${session.projectId}:${session.threadId}`, session);
    },
    deleteSession(target) {
      deleted.push(target);
      mem.delete(`${target.projectId}:${target.threadId}`);
    },
  };

  const services = createHostReadServices(undefined, { ...options(factory), cache });
  try {
    await until(services);
    // 等待 shell 基线落地（避免在 shell 未就绪前触发一次空 reopen）
    await new Promise<void>((resolve) => {
      const check = (snap: Snapshot) => {
        if (snap.projects.length > 0) {
          stop();
          resolve();
        }
      };
      const stop = services.onState(check);
      void services.snapshot().then(check);
    });
    // 1. 首次观察定时任务会话并完成加载 -> 写入展示缓存。
    const releaseFirst = services.reads!.watch!({ projectId: "alias", threadId: "sched-thread" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterFirst = (await services.snapshot()).projects[0].state.threads["sched-thread"];
    expect(afterFirst?.staleHistory).toBeUndefined();
    expect(afterFirst?.turns[0]?.items[0]?.text).toBe("first-run-body");
    expect(saved.length).toBeGreaterThanOrEqual(1);
    releaseFirst();

    // 2. 再次观察同一会话且 session.watch 在途：立即同步返回带 staleHistory 的只读预览，零加载空白。
    holdSecondWatch = true;
    const releaseSecond = services.reads!.watch!({ projectId: "alias", threadId: "sched-thread" });
    const duringPending = (await services.snapshot()).projects[0].state.threads["sched-thread"];
    expect(duringPending?.staleHistory).toBe(true);
    expect(duringPending?.turns[0]?.items[0]?.text).toBe("first-run-body");

    releaseSecondWatch();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterFresh = (await services.snapshot()).projects[0].state.threads["sched-thread"];
    expect(afterFresh?.staleHistory).toBeUndefined();
    expect(afterFresh?.turns[0]?.items[0]?.text).toBe("second-run-body");
    releaseSecond();

    // 3. 权威报错 THREAD_NOT_FOUND 时立即驱逐缓存并清空旧预览。
    holdSecondWatch = false;
    failThirdWatch = true;
    const releaseThird = services.reads!.watch!({ projectId: "alias", threadId: "sched-thread" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterDeleted = (await services.snapshot()).projects[0].state.threads["sched-thread"];
    expect(afterDeleted).toBeUndefined();
    expect(deleted).toEqual([
      { hostId: "host", projectId: project.projectId, threadId: "sched-thread" },
    ]);
    releaseThird();
  } finally {
    releaseSecondWatch?.();
    disposeHostReadServices(services);
  }
});

it("retains authorized Web capabilities across transient disconnect and updates on reconnect", async () => {
  const wire = transport();
  let disconnect: (() => void) | undefined;
  let resumeConnect: (() => void) | undefined;
  let attempt = 0;
  let writeMethods = ["desktop.command", "session.send", "session.control", "session.create"];
  const services = createHostReadServices(
    undefined,
    options(async (lifecycle) => {
      attempt += 1;
      if (attempt === 2) {
        await new Promise<void>((resolve) => {
          resumeConnect = resolve;
        });
      }
      disconnect = lifecycle.onClose;
      const base = await wire.factory(lifecycle);
      return {
        ...base,
        identity: {
          ...base.identity,
          writeMethods,
        },
        transport: {
          ...base.transport,
          async write() {
            return {};
          },
        },
      };
    }),
  );
  try {
    await until(services);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(services.capabilities).toMatchObject({
      mutations: true,
      conversationSubmit: true,
      conversationCreate: true,
    });
    // 模拟 WebSocket 瞬时断线进入 connecting：已授权能力保留，避免卸载输入框/排队编辑。
    disconnect?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await services.snapshot()).connection?.state).toBe("connecting");
    expect(services.capabilities).toMatchObject({
      mutations: true,
      conversationSubmit: true,
      conversationCreate: true,
    });
    // 重连后若 Host 收窄为只读授权，立即按权威连接刷新为只读。
    writeMethods = [];
    resumeConnect?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await services.snapshot()).connection?.state).toBe("ready");
    expect(services.capabilities).toMatchObject({
      mutations: false,
      conversationSubmit: false,
      conversationCreate: false,
    });
  } finally {
    resumeConnect?.();
    disposeHostReadServices(services);
  }
});

it.each([
  "revision",
  "same",
  "choices",
  "unknown",
  "twice",
  "profile",
  "permissionMode",
  "approvalTools",
  "preapprovedTools",
  "appendInstructions",
  "selectedSkills",
])(
  "retries a pre-admission stale configuration only once and only for unchanged intent (%s)",
  async (mode) => {
    const configuration = { revision: 7, parameters: { reasoningEffort: "high" } };
    const wire = transport({
      ...observation,
      thread: { ...observation.thread, desktop: { configuration } },
    });
    const writes: { revision: unknown; id?: string }[] = [];
    const services = createHostReadServices(
      undefined,
      options(async (lifecycle) => {
        const base = await wire.factory(lifecycle);
        return {
          ...base,
          identity: { ...base.identity, writeMethods: ["session.send"] },
          transport: {
            ...base.transport,
            async request(method, params, context) {
              return structuredClone(await base.transport.request(method, params, context));
            },
            async write(method, params, _context, id) {
              expect(method).toBe("session.send");
              expect(params).not.toHaveProperty("enqueue");
              writes.push({ revision: params.expectedConfigRevision, id });
              if (writes.length === 1 || mode === "twice") {
                if (mode !== "same") configuration.revision++;
                if (mode === "choices") configuration.parameters.reasoningEffort = "low";
                if (mode === "profile")
                  Object.assign(configuration, {
                    profile: {
                      id: "plan",
                      revision: "2",
                      displayName: "Plan",
                      instructions: "Review",
                    },
                  });
                if (mode === "selectedSkills")
                  Object.assign(configuration, {
                    selectedSkills: [{ id: "changed", revision: "1" }],
                  });
                if (
                  [
                    "permissionMode",
                    "approvalTools",
                    "preapprovedTools",
                    "appendInstructions",
                  ].includes(mode)
                )
                  Object.assign(configuration, {
                    options: { [mode]: mode.endsWith("Tools") ? ["write"] : "changed" },
                  });
                throw Object.assign(Error("changed"), {
                  code: "TARGET_CHANGED",
                  submissionUnknown: mode === "unknown",
                });
              }
              return {
                admissionState: "accepted",
                commandId: id,
                turnId: "accepted",
                threadId: "thread",
              };
            },
          },
        };
      }),
    );
    try {
      await until(services);
      await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
      const requestId = crypto.randomUUID();
      const result = call(services, "send", {
        projectId: "alias",
        threadId: "thread",
        requestId,
        text: "1",
        enqueue: false,
      });
      if (mode === "revision") await expect(result).resolves.toMatchObject({ turnId: "accepted" });
      else await expect(result).rejects.toBeTruthy();
      const retries = mode === "revision" || mode === "twice";
      expect(writes).toEqual(
        (retries ? [7, 8] : [7]).map((revision) => ({ revision, id: requestId })),
      );
    } finally {
      disposeHostReadServices(services);
    }
  },
);

it.each(["matching", "changed generation", "changed policy"])(
  "preserves the original staged target without reselecting it (%s)",
  async (mode) => {
    const configuration = { revision: 7, options: { approvalTools: ["read"] } };
    const native = {
      ...observation,
      thread: { ...observation.thread, desktop: { configuration } },
    };
    const wire = transport(native);
    const write = vi.fn(
      async (_method: string, _params: unknown, _context: unknown, id?: string) => ({
        admissionState: "accepted",
        commandId: id,
        threadId: "thread",
        turnId: "accepted",
      }),
    );
    const services = createHostReadServices(
      undefined,
      options(async (lifecycle) => {
        const base = await wire.factory(lifecycle);
        return {
          ...base,
          identity: { ...base.identity, writeMethods: ["session.send"] },
          transport: {
            ...base.transport,
            write,
            async request(method, params, context) {
              if (method === "session.watch")
                return {
                  ...identity,
                  ...context,
                  subscriptionId: "watch",
                  threadId: params.threadId,
                  snapshot: native,
                };
              return base.transport.request(method, params, context);
            },
          },
        };
      }),
    );
    try {
      await until(services);
      await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
      const dispatch = vi.fn();
      const requestId = crypto.randomUUID();
      const release = services.writes!.stageSend!(
        "alias",
        "thread",
        requestId,
        dispatch,
        undefined,
        false,
        {
          projectId: "alias",
          generation: mode === "changed generation" ? "old" : "core-gen",
          configuration: structuredClone(configuration),
          steer: false,
        },
      );
      try {
        await services.reads!.selectSession(null);
        if (mode === "changed policy") configuration.options.approvalTools = ["write"];
        const result = call(services, "send", {
          projectId: "alias",
          threadId: "thread",
          requestId,
          text: "staged",
        });
        if (mode === "matching") {
          await expect(result).resolves.toMatchObject({ turnId: "accepted" });
          expect(dispatch).toHaveBeenCalledOnce();
          expect(write.mock.calls.map(([method, params]) => [method, params])).toEqual([
            [
              "session.send",
              expect.objectContaining({ threadId: "thread", expectedConfigRevision: 7 }),
            ],
          ]);
        } else {
          await expect(result).rejects.toMatchObject({
            code: mode === "changed generation" ? "STALE_CONNECTION" : "RESYNC_REQUIRED",
          });
          expect(dispatch).not.toHaveBeenCalled();
          expect(write).not.toHaveBeenCalled();
        }
        expect(wire.requests.filter((row) => row.method === "session.open")).toHaveLength(1);
      } finally {
        release();
      }
    } finally {
      disposeHostReadServices(services);
    }
  },
);

it.each([false, true])(
  "exposes a stable schedule API only with the Host grant (%s)",
  async (granted) => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    const wire = transport();
    const services = createHostReadServices(
      undefined,
      options(async (lifecycle) => {
        const opened = await wire.factory(lifecycle);
        return {
          ...opened,
          identity: { ...opened.identity, writeMethods: granted ? ["schedules.list"] : [] },
          transport: { ...opened.transport, write: vi.fn() },
        };
      }),
    );
    try {
      expect(services.schedules).toBeUndefined();
      await until(services);
      expect(Boolean(services.schedules)).toBe(granted);
      expect(services.schedules).toBe(services.schedules);
    } finally {
      disposeHostReadServices(services);
      vi.unstubAllGlobals();
    }
  },
);

it("preserves degraded-to-queue queueItemId on both send and steer receipts", async () => {
  const wire = transport({
    ...observation,
    thread: { ...observation.thread, desktop: { configuration: { revision: 7 } } },
  });
  const services = createHostReadServices(
    undefined,
    options(async (lifecycle) => {
      const opened = await wire.factory(lifecycle);
      return {
        ...opened,
        identity: {
          ...opened.identity,
          writeMethods: ["session.send", "session.control"],
        },
        transport: {
          ...opened.transport,
          write: async (
            method: string,
            _params: unknown,
            _context: unknown,
            commandId?: string,
          ) => ({
            admissionState: "accepted",
            commandId,
            method,
            target: { threadId: "thread" },
            threadId: "thread",
            queued: true,
            receipt: { queueItemId: method === "session.control" ? "q-steer-1" : "q-send-1" },
          }),
        },
      };
    }),
  );
  try {
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    const { call } = await import("./services.js");
    const sendReceipt = await call(services, "send", {
      projectId: "alias",
      threadId: "thread",
      text: "queued send",
      requestId: "55555555-5555-4555-8555-555555555555",
    });
    expect(sendReceipt).toEqual({
      threadId: "thread",
      queued: true,
      queueItemId: "q-send-1",
    });
    const steerReceipt = await call(services, "steer", {
      projectId: "alias",
      threadId: "thread",
      text: "degraded steer",
      expectedTurnId: "turn-1",
      requestId: "66666666-6666-4666-8666-666666666666",
    });
    expect(steerReceipt).toEqual({
      threadId: "thread",
      queued: true,
      queueItemId: "q-steer-1",
    });
  } finally {
    disposeHostReadServices(services);
  }
});

it("preserves degraded idle turnId on steer receipt when Host starts a new turn", async () => {
  const wire = transport({
    ...observation,
    thread: { ...observation.thread, desktop: { configuration: { revision: 7 } } },
  });
  const services = createHostReadServices(
    undefined,
    options(async (lifecycle) => {
      const opened = await wire.factory(lifecycle);
      return {
        ...opened,
        identity: {
          ...opened.identity,
          writeMethods: ["session.send", "session.control"],
        },
        transport: {
          ...opened.transport,
          write: async (
            method: string,
            _params: unknown,
            _context: unknown,
            commandId?: string,
          ) => ({
            admissionState: "accepted",
            commandId,
            method,
            target: { threadId: "thread" },
            threadId: "thread",
            turnId: "turn-degraded-idle-1",
            receipt: { turnId: "turn-degraded-idle-1", degradedToQueue: true },
          }),
        },
      };
    }),
  );
  try {
    await until(services);
    await services.reads!.selectSession({ projectId: "alias", threadId: "thread" });
    const { call } = await import("./services.js");
    const steerReceipt = await call(services, "steer", {
      projectId: "alias",
      threadId: "thread",
      text: "degraded idle steer",
      expectedTurnId: "turn-ended",
      requestId: "77777777-7777-4777-8777-777777777777",
    });
    expect(steerReceipt).toEqual({
      threadId: "thread",
      turnId: "turn-degraded-idle-1",
    });
  } finally {
    disposeHostReadServices(services);
  }
});

it("follow-up send does not fail when concurrent selectSession(mode: auto) overlaps initial open", async () => {
  const wire = transport({
    ...observation,
    thread: { ...observation.thread, desktop: { configuration: { revision: 1 } } },
  });
  let openCalls = 0;
  const openGates: Array<() => void> = [];
  const writeCalls: Array<{ method: string; params: unknown }> = [];
  const services = createHostReadServices(
    undefined,
    options(async (lifecycle) => {
      const opened = await wire.factory(lifecycle);
      return {
        ...opened,
        identity: {
          ...opened.identity,
          sessionOpenAuto: true,
          writeMethods: ["session.send"],
        },
        transport: {
          ...opened.transport,
          request: async (method, params, context) => {
            if (method === "session.open") {
              openCalls += 1;
              await new Promise<void>((resolve) => {
                openGates.push(resolve);
              });
            }
            return opened.transport.request(method, params, context);
          },
          write: async (method: string, params: unknown, _context: unknown, commandId?: string) => {
            writeCalls.push({ method, params });
            return {
              admissionState: "accepted",
              commandId,
              method,
              target: { threadId: "thread" },
              threadId: "thread",
              queued: true,
              receipt: { queueItemId: "q-followup-2" },
            };
          },
        },
      };
    }),
  );
  try {
    await until(services);
    const { call } = await import("./services.js");
    // 复现 1-RTT 建会后 Composer 子 effect 抢先 drain 追发 "2"（无 mode）与父级导航 selectSession(mode: "auto") 竞态。
    const sendPromise = call(services, "send", {
      projectId: "alias",
      threadId: "thread",
      text: "2",
      enqueue: true,
      requestId: "88888888-8888-4888-8888-888888888888",
    });
    await vi.waitFor(() => expect(openCalls).toBeGreaterThanOrEqual(1));
    const navOpenPromise = services.reads!.selectSession({
      projectId: "alias",
      threadId: "thread",
      mode: "auto",
    });
    expect(openCalls).toBe(1);
    expect(writeCalls).toHaveLength(0);
    openGates[0]();
    await navOpenPromise;
    const receipt = await sendPromise;
    expect(receipt).toEqual({
      threadId: "thread",
      queued: true,
      queueItemId: "q-followup-2",
    });
    expect(openCalls).toBe(1);
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0]).toMatchObject({
      method: "session.send",
      params: expect.objectContaining({
        threadId: "thread",
        expectedConfigRevision: 1,
        text: "2",
      }),
    });
  } finally {
    disposeHostReadServices(services);
  }
});

it("follow-up send waits for superseding reconnect selectSession on the same thread instead of failing early", async () => {
  const wire = transport({
    ...observation,
    thread: { ...observation.thread, desktop: { configuration: { revision: 1 } } },
  });
  let openCalls = 0;
  const openGates: Array<() => void> = [];
  const services = createHostReadServices(
    undefined,
    options(async (lifecycle) => {
      const opened = await wire.factory(lifecycle);
      return {
        ...opened,
        identity: {
          ...opened.identity,
          sessionOpenAuto: true,
          writeMethods: ["session.send"],
        },
        transport: {
          ...opened.transport,
          request: async (method, params, context) => {
            if (method === "session.open") {
              openCalls += 1;
              await new Promise<void>((resolve) => {
                openGates.push(resolve);
              });
            }
            return opened.transport.request(method, params, context);
          },
          write: async (
            method: string,
            _params: unknown,
            _context: unknown,
            commandId?: string,
          ) => ({
            admissionState: "accepted",
            commandId,
            method,
            target: { threadId: "thread" },
            threadId: "thread",
            queued: true,
            receipt: { queueItemId: "q-followup-reconnect" },
          }),
        },
      };
    }),
  );
  try {
    await until(services);
    const { call } = await import("./services.js");
    const sendPromise = call(services, "send", {
      projectId: "alias",
      threadId: "thread",
      text: "2",
      enqueue: true,
      requestId: "99999999-9999-4999-8999-999999999999",
    });
    await vi.waitFor(() => expect(openCalls).toBe(1));
    // 强制 reconnect 抢占同线程在途 open，原 send 必须等待后继 open 完成而非在 loading 期抛错。
    const reconnectPromise = services.reads!.selectSession({
      projectId: "alias",
      threadId: "thread",
      reconnect: true,
    });
    await vi.waitFor(() => expect(openCalls).toBe(2));
    // 先释放被抢占的第 1 个 open，此时 session 仍为 loading；再释放第 2 个 open。
    openGates[0]();
    await new Promise(setImmediate);
    openGates[1]();
    await reconnectPromise;
    await expect(sendPromise).resolves.toEqual({
      threadId: "thread",
      queued: true,
      queueItemId: "q-followup-reconnect",
    });
  } finally {
    disposeHostReadServices(services);
  }
});

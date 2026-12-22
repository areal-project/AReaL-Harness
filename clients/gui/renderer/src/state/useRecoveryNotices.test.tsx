import { afterEach, expect, it, vi } from "vite-plus/test";
import type { PlatformServices, Snapshot } from "../services.js";

const hooks = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const effects: Array<() => void> = [];
  let stateIndex = 0;
  let refIndex = 0;
  return {
    reset() {
      states.length = 0;
      refs.length = 0;
      effects.length = 0;
      stateIndex = 0;
      refIndex = 0;
    },
    beginRender() {
      stateIndex = 0;
      refIndex = 0;
      effects.length = 0;
    },
    flushEffects() {
      for (const effect of effects.splice(0)) effect();
    },
    useState<T>(initial: T | (() => T)) {
      const index = stateIndex++;
      if (!(index in states)) {
        states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((previous: T) => T)) => {
        states[index] =
          typeof next === "function" ? (next as (previous: T) => T)(states[index] as T) : next;
      };
      return [states[index] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const index = refIndex++;
      if (!(index in refs)) refs[index] = { current: initial };
      return refs[index] as { current: T };
    },
    useEffect(effect: () => void) {
      effects.push(effect);
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      return fn;
    },
  };
});

vi.mock("react", () => ({
  useState: hooks.useState,
  useRef: hooks.useRef,
  useEffect: hooks.useEffect,
  useCallback: hooks.useCallback,
}));

vi.mock("../i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id }),
}));

vi.mock("../errors/autoReconcile.js", () => ({
  scheduleReconcile: (probe: () => Promise<void>, onExhausted: () => void) => {
    void probe().then(() => onExhausted());
    return () => {};
  },
}));

import { useRecoveryNotices } from "./useRecoveryNotices.js";

afterEach(() => {
  hooks.reset();
  vi.restoreAllMocks();
});

function createHarness(
  initialSnapshot: Snapshot,
  initialSelection: { projectId: string; threadId: string; connectionGeneration: number },
  invoke: (name: string, params: Record<string, unknown>) => Promise<unknown>,
) {
  let snapshot = initialSnapshot;
  let selection = initialSelection;
  const services = {
    writes: {
      route: async (name: string, params: Record<string, unknown>) => {
        const value = await invoke(name, params);
        return value === undefined ? { routed: true } : { routed: true, value };
      },
    },
    command: async (name: string, params: Record<string, unknown>) => {
      try {
        return { ok: true, value: await invoke(name, params) };
      } catch (error) {
        return { ok: false, error };
      }
    },
    snapshot: async () => snapshot,
  } as unknown as PlatformServices;
  function RenderNotices() {
    hooks.beginRender();
    const result = useRecoveryNotices(services, snapshot, selection);
    hooks.flushEffects();
    return result;
  }
  return {
    setSnapshot(next: Snapshot) {
      snapshot = next;
    },
    setSelection(next: { projectId: string; threadId: string; connectionGeneration: number }) {
      selection = next;
    },
    render: RenderNotices,
  };
}

it("routes projectless draft failures to the empty view while keeping the real projectId for UNKNOWN reconcile", async () => {
  const calls: Array<{ name: string; params: Record<string, unknown> }> = [];
  const unknownRequestId = "00000000-0000-4000-8000-000000000001";
  let connectStep = 0;
  const harness = createHarness(
    {
      connection: { state: "ready" },
      projects: [
        {
          id: "host-projectless",
          projectless: true,
          root: "/tmp/projectless",
          core: { connectionGeneration: 1 },
          state: { connected: false, hostState: "unavailable" },
        },
      ],
    } as Snapshot,
    { projectId: "", threadId: "", connectionGeneration: 0 },
    async (name, params) => {
      calls.push({ name, params });
      if (name === "connect") {
        connectStep += 1;
        if (connectStep === 1) {
          throw Object.assign(new Error("blocked"), {
            code: "ACTIVATION_BLOCKED",
            causeCode: "migrationBlocked",
          });
        }
        if (connectStep === 2)
          throw Object.assign(new Error("unknown"), {
            submissionUnknown: true,
            requestId: unknownRequestId,
          });
        if (connectStep === 3) throw new Error("retry failed");
      }
      return undefined;
    },
  );

  let view = harness.render();
  await expect(view.action("connect", { projectId: "host-projectless" })).rejects.toThrow(
    "blocked",
  );
  view = harness.render();
  expect(view.operationNotices).toHaveLength(1);
  expect(view.operationNotices[0]).toMatchObject({
    projectId: "host-projectless",
    viewProjectId: "",
    kind: "error",
  });

  await expect(view.action("connect", { projectId: "host-projectless" })).rejects.toThrow(
    "unknown",
  );
  harness.render();
  await vi.waitFor(() =>
    expect(calls).toContainEqual({
      name: "reconcile",
      params: { projectId: "host-projectless", requestId: unknownRequestId },
    }),
  );
  view = harness.render();
  expect(calls.filter(({ name }) => name === "reconcile")).toHaveLength(1);
  const unknown = view.operationNotices.find((notice) => notice.requestId === unknownRequestId);
  expect(unknown).toMatchObject({
    kind: "unconfirmed",
    viewProjectId: "",
    projectId: "host-projectless",
  });
  await expect(view.action("connect", { projectId: "host-projectless" })).rejects.toThrow(
    "retry failed",
  );
  expect(harness.render().operationNotices).toEqual([
    unknown,
    expect.objectContaining({ detail: "retry failed" }),
  ]);
  await view.action("connect", { projectId: "host-projectless" });
  expect(harness.render().operationNotices).toEqual([unknown]);
});

it("clears prior connect error notices after reconnect upgrades the generation without disturbing other threads", async () => {
  let connectAttempt = 0;
  let harness!: ReturnType<typeof createHarness>;
  harness = createHarness(
    {
      connection: { state: "ready" },
      projects: [
        {
          id: "p1",
          root: "/tmp/p1",
          core: { connectionGeneration: 1 },
          state: { connected: false, hostState: "unavailable" },
        },
      ],
    } as Snapshot,
    { projectId: "p1", threadId: "t1", connectionGeneration: 1 },
    async (name, params) => {
      if (name === "connect" && params.threadId === "t1") {
        connectAttempt += 1;
        if (connectAttempt === 1) {
          throw Object.assign(new Error("blocked"), {
            code: "ACTIVATION_BLOCKED",
            causeCode: "migrationBlocked",
          });
        }
        harness.setSnapshot({
          connection: { state: "ready" },
          projects: [
            {
              id: "p1",
              root: "/tmp/p1",
              core: { connectionGeneration: 2 },
              state: { connected: true, hostState: "ready" },
            },
          ],
        } as Snapshot);
        harness.setSelection({ projectId: "p1", threadId: "t1", connectionGeneration: 2 });
        return undefined;
      }
      if (name === "connect" && params.threadId === "t2") {
        throw Object.assign(new Error("blocked-t2"), {
          code: "ACTIVATION_BLOCKED",
          causeCode: "migrationBlocked",
        });
      }
      return undefined;
    },
  );

  let view = harness.render();
  await expect(
    view.action("connect", { projectId: "p1", threadId: "t1", resumeScheduling: true }),
  ).rejects.toThrow("blocked");
  view = harness.render();
  expect(view.operationNotices).toHaveLength(1);

  harness.setSelection({ projectId: "p1", threadId: "t2", connectionGeneration: 1 });
  view = harness.render();
  await expect(
    view.action("connect", { projectId: "p1", threadId: "t2", resumeScheduling: true }),
  ).rejects.toThrow("blocked-t2");
  view = harness.render();
  expect(view.operationNotices).toHaveLength(1);

  harness.setSelection({ projectId: "p1", threadId: "t1", connectionGeneration: 1 });
  view = harness.render();
  await expect(
    view.action("connect", { projectId: "p1", threadId: "t1", resumeScheduling: true }),
  ).resolves.toMatchObject({ connection: { state: "ready" } });
  view = harness.render();
  expect(view.operationNotices).toHaveLength(0);

  harness.setSelection({ projectId: "p1", threadId: "t2", connectionGeneration: 2 });
  view = harness.render();
  expect(view.operationNotices).toHaveLength(1);
});

function connectSnapshot(connectionGeneration: number): Snapshot {
  return {
    connection: { state: "ready" },
    projects: [{ id: "p1", root: "/tmp/p1", core: { connectionGeneration } }],
  } as Snapshot;
}

it("clears the G0 error when an immediate retry reaches G1 before the next render", async () => {
  const invoke = vi
    .fn()
    .mockRejectedValueOnce(new Error("G0 failed"))
    .mockResolvedValueOnce(undefined);
  const harness = createHarness(
    connectSnapshot(0),
    { projectId: "p1", threadId: "t1", connectionGeneration: 0 },
    invoke,
  );
  const { action } = harness.render();
  await expect(action("connect", { projectId: "p1" })).rejects.toThrow("G0 failed");
  const retry = action("connect", { projectId: "p1" });
  harness.setSnapshot(connectSnapshot(1));
  expect(await retry).toMatchObject({ projects: [{ core: { connectionGeneration: 1 } }] });
  expect(harness.render().operationNotices).toEqual([]);
});

it.each(["failure", "success"])(
  "preserves the newer connect error after a late %s",
  async (outcome) => {
    let finishOlder!: () => void;
    const older = new Promise<void>((resolve, reject) => {
      finishOlder = outcome === "success" ? resolve : () => reject(new Error("older failure"));
    });
    const invoke = vi
      .fn()
      .mockReturnValueOnce(older)
      .mockRejectedValueOnce(new Error("newer failure"));
    const harness = createHarness(
      connectSnapshot(0),
      { projectId: "p1", threadId: "t1", connectionGeneration: 0 },
      invoke,
    );
    const { action } = harness.render();
    const first = action("connect", { projectId: "p1" });
    await expect(action("connect", { projectId: "p1" })).rejects.toThrow("newer failure");
    const [newer] = harness.render().operationNotices;
    expect(newer?.detail).toContain("newer failure");
    finishOlder();
    if (outcome === "failure") await expect(first).rejects.toThrow("older failure");
    else await first;
    expect(harness.render().operationNotices).toEqual([newer]);
  },
);

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vite-plus/test";
import { buildStandaloneSurfaceUrl, parseStandaloneSurface } from "./standaloneSurfaceRoute.ts";

describe("standaloneSurfaceRoute", () => {
  test("returns null for default workbench URLs and unknown surfaces", () => {
    expect(parseStandaloneSurface("")).toBeNull();
    expect(parseStandaloneSurface("?foo=bar")).toBeNull();
    expect(parseStandaloneSurface("?surface=settings")).toBeNull();
  });

  test("parses standalone bots surface route", () => {
    expect(parseStandaloneSurface("?surface=bots")).toEqual({ kind: "bots" });
    expect(parseStandaloneSurface("?surface=%20bots%20")).toEqual({ kind: "bots" });
  });

  test("parses standalone trajectory surface route with project and thread ids", () => {
    expect(parseStandaloneSurface("?surface=trajectory&projectId=proj-1&threadId=thr-9")).toEqual({
      kind: "trajectory",
      projectId: "proj-1",
      threadId: "thr-9",
    });
    expect(parseStandaloneSurface("?surface=trajectory")).toEqual({
      kind: "trajectory",
      projectId: "",
      threadId: "",
    });
  });

  test("builds canonical standalone surface URLs without leaking stale query params", () => {
    expect(
      buildStandaloneSurfaceUrl({ kind: "bots" }, "http://127.0.0.1:5173/?projectId=old"),
    ).toBe("http://127.0.0.1:5173/?surface=bots");
    expect(
      buildStandaloneSurfaceUrl(
        { kind: "trajectory", projectId: "p1", threadId: "t2" },
        "http://127.0.0.1:5173/",
      ),
    ).toBe("http://127.0.0.1:5173/?surface=trajectory&projectId=p1&threadId=t2");
  });

  test("main App shell does not eagerly preload Bots workspace on startup", () => {
    const appPath = fileURLToPath(new URL("./App.tsx", import.meta.url));
    const source = readFileSync(appPath, "utf8");
    expect(source).not.toContain("preloadBotsWorkspace");
  });
});

import { HostClient } from "@areal/client";
import { vi } from "vite-plus/test";

const origin = "http://127.0.0.1:5173";
test("rebuilds both routes from the loopback origin alone", () => {
  const base =
    "http://user:pass@127.0.0.1:5173/private/path?ticket=old&secret=old&root=old#fragment";
  expect(buildStandaloneSurfaceUrl({ kind: "bots" }, base)).toBe(origin + "/?surface=bots");
  expect(
    buildStandaloneSurfaceUrl({ kind: "trajectory", projectId: "P", threadId: "T" }, base),
  ).toBe(origin + "/?surface=trajectory&projectId=P&threadId=T");
  for (const bad of ["file:///tmp/app", "https://example.com", "http://127.0.0.1.example.com"])
    expect(() => buildStandaloneSurfaceUrl({ kind: "bots" }, bad)).toThrow();
  for (const id of ["/private/path", "C:\\path", "%2Fpath", "T&ticket=x"])
    expect(() =>
      buildStandaloneSurfaceUrl({ kind: "trajectory", projectId: "P", threadId: id }, origin),
    ).toThrow();
});
test("cold starts never inherit missing ids or route management pages", () => {
  for (const kind of ["diagnostics", "settings", "tasks", "admin"])
    expect(parseStandaloneSurface("?surface=" + kind)).toBeNull();
  for (const [projectId, threadId] of [
    ["P", ""],
    ["", "T"],
    ["", ""],
  ]) {
    const route = { kind: "trajectory", projectId, threadId } as const;
    expect(
      parseStandaloneSurface(
        new URL(buildStandaloneSurfaceUrl(route, origin + "?projectId=old&threadId=old")).search,
      ),
    ).toEqual(route);
  }
});
test("expired or wrong-origin bootstrap never opens a socket", async () => {
  const socket = vi.fn();
  vi.stubGlobal("WebSocket", socket);
  try {
    for (const bad of [{ expiresAt: 0 }, { origin: "areal-ui://app" }, { ticket: "" }]) {
      const client = new HostClient({
        origin,
        bootstrap: async () => ({
          version: 1,
          origin,
          hostId: "h",
          generation: "g",
          websocketUrl: "ws://127.0.0.1:5173",
          ticket: "fixture",
          expiresAt: Date.now() + 60000,
          ...bad,
        }),
      });
      try {
        await client.retry();
        expect(client.snapshot().connection).toBe("offline");
        expect(client.writable("desktop.command")).toBe(false);
      } finally {
        client.close();
      }
    }
    expect(socket).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
test("cold start, explicit grant, revocation and re-auth discard stale authority", async () => {
  let grants: string[] | undefined;
  let generation = "g1";
  const write = vi.fn(async () => ({}));
  const client = new HostClient({
    origin,
    bootstrap: async () => undefined,
    transport: async () => {
      if (!grants) throw new Error("Pairing required");
      return {
        identity: {
          hostId: "h",
          hostGeneration: generation,
          gatewayGeneration: generation,
          connectionId: "c",
          writeMethods: grants,
        },
        transport: {
          write,
          close() {},
          async request() {
            return {
              connectionId: "c",
              gatewayGeneration: generation,
              subscriptionId: "s",
              sequence: 0,
              snapshot: { projects: [], navigation: [] },
            };
          },
        },
      };
    },
  });
  try {
    await client.retry();
    expect(client.snapshot().connection).toBe("offline");
    grants = [];
    await client.retry();
    expect(client.snapshot().connection).toBe("ready");
    await expect(client.command("session.send", "p", {}, "r")).rejects.toThrow(
      "Host writes unavailable",
    );
    grants = ["session.send"];
    await client.retry();
    expect(client.writable("session.send")).toBe(true);
    await expect(client.command("session.send", "foreign", {}, "r")).rejects.toThrow(
      "Project Core unavailable",
    );
    grants = undefined;
    await client.retry();
    expect(client.snapshot().connection).toBe("offline");
    expect(client.writable("session.send")).toBe(false);
    generation = "g2";
    grants = [];
    await client.retry();
    expect(client.snapshot()).toMatchObject({
      connection: "ready",
      identity: { hostGeneration: generation },
    });
    expect(client.writable("session.send")).toBe(false);
    expect(write).not.toHaveBeenCalled();
  } finally {
    client.close();
  }
});

test("trajectory retains its session until unmount and ignores a late open failure", async () => {
  const { retainTrajectory } = await import("./StandaloneTrajectory.js");
  let rejectOpen!: (error: Error) => void;
  const pending = new Promise<void>((_, reject) => {
    rejectOpen = reject;
  });
  const selectSession = vi.fn(async (target: unknown) => {
    if (target) await pending;
  });
  const failed = vi.fn();
  const target = { projectId: "project", threadId: "thread" };
  const action = vi.fn();
  const release = retainTrajectory({ selectSession }, target, failed, action);
  expect(action).not.toHaveBeenCalled();
  expect(selectSession.mock.calls).toEqual([[{ ...target, mode: "auto" }]]);
  release();
  expect(selectSession).toHaveBeenLastCalledWith(null);
  rejectOpen(new Error("previous connection closed"));
  await Promise.allSettled(selectSession.mock.results.map((result) => result.value));
  expect(failed).not.toHaveBeenCalled();
});

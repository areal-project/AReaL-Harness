import vectors from "../../../../schemas/surface-v2-contract-vectors.json";
import { HostClient, readScopedV2Bootstrap, readHostBootstrap } from "@areal/client";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { getBrowserHostBootstrap, scopedBootstrap, scopedRoute } from "./browser-host-bootstrap.js";

const origin = "http://127.0.0.1:5173";
afterEach(() => vi.unstubAllGlobals());

test.each(
  ["/settings", "/tasks", "/bots", "/trajectory?projectId=p-A&threadId=t_1"].flatMap((path) =>
    vectors
      .filter((row) => row.stage === "live" || row.stage === "echo")
      .map((row) => ({ path, row })),
  ),
)(
  "scoped $path $row.name consumes a fresh in-memory ticket on every connection",
  async ({ path, row }) => {
    const origin = row.pageOrigin;
    const ticket = row.result;
    const location = new URL(path, origin);
    const persist = vi.fn(),
      pair = vi.fn(),
      postMessage = vi.fn();
    const surfaceWindow = {
      location,
      postMessage,
      arealAcceptSurfaceTicket: vi.fn<(value: unknown) => boolean>(),
    };
    vi.stubGlobal("window", surfaceWindow);
    vi.stubGlobal("localStorage", { setItem: persist });
    vi.stubGlobal("sessionStorage", { setItem: persist });
    vi.stubGlobal("document", Object.defineProperty({}, "cookie", { set: persist }));
    vi.stubGlobal("fetch", pair);
    vi.stubGlobal("indexedDB", { open: pair });
    vi.stubGlobal("crypto", { subtle: { generateKey: pair } });
    const messages: { method: string; params: Record<string, unknown> }[] = [];
    const sockets: Socket[] = [];
    class Socket {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      onmessage?: (frame: { data: string }) => void;
      onclose?: () => void;
      constructor(url: string) {
        expect(url).toBe(ticket.websocketUrl);
        sockets.push(this);
        queueMicrotask(() => this.onopen?.());
      }
      close() {}
      send(data: string) {
        const message = JSON.parse(data);
        messages.push(message);
        const identity = { connectionId: "conn", gatewayGeneration: "gen" };
        const result =
          message.method === "hello"
            ? {
                ...identity,
                hostId: "host",
                generation: "gen",
                capabilities: row.echo,
                negotiatedCapabilities: ["gui-read-v1", "gui-write-v1"],
                writeMethods: ["manage.read"],
                writeLimits: {},
              }
            : {
                ...identity,
                subscriptionId: "sub",
                sequence: 0,
                snapshot: { projects: [], navigation: [] },
              };
        queueMicrotask(() =>
          this.onmessage?.({ data: JSON.stringify({ version: 1, id: message.id, result }) }),
        );
      }
    }
    vi.stubGlobal("WebSocket", Socket);
    const scoped = scopedBootstrap(location)!;
    expect(scoped.route.kind).toBe(location.pathname.slice(1));
    if (scoped.route.kind === "trajectory")
      expect(scoped.route).toEqual({ kind: "trajectory", projectId: "p-A", threadId: "t_1" });
    await expect(getBrowserHostBootstrap()).rejects.toThrow("Scoped ticket required");
    const client = new HostClient({
      origin,
      scopedSurface: scoped.route.kind,
      bootstrap: scoped.bootstrap,
      writes: true,
    });
    try {
      const connected = client.retry();
      expect(surfaceWindow.arealAcceptSurfaceTicket({ ...ticket, origin: origin + "1" })).toBe(
        false,
      );
      expect(
        surfaceWindow.arealAcceptSurfaceTicket({
          ...ticket,
          websocketUrl: ticket.websocketUrl + "?leak",
        }),
      ).toBe(false);
      expect(surfaceWindow.arealAcceptSurfaceTicket(ticket)).toBe(true);
      expect(surfaceWindow.arealAcceptSurfaceTicket(ticket)).toBe(false);
      await connected;
      if (row.stage === "echo") {
        expect(client.readsSnapshot().shell.state).not.toBe("fresh");
        expect(messages.map((m) => m.method)).toEqual(["hello"]);
        return;
      }
      expect(client.readsSnapshot().shell.state).toBe("fresh");
      const method = scoped.route.kind === "trajectory" ? "web.surfaceSession" : "shell.subscribe";
      expect(messages.map((m) => m.method)).toEqual(["hello", method]);
      expect(messages[0].params.ticket).toBe(ticket.scopedWsTicket);
      expect(messages[0].params.capabilities).toEqual(row.hello);
      sockets[0].onclose?.();
      await Promise.resolve();
      expect(sockets.length).toBe(1);
      if (row.name === "v2")
        expect(
          surfaceWindow.arealAcceptSurfaceTicket({
            ...vectors[0].result,
            origin,
            websocketUrl: `ws://${location.host}/host/socket`,
          }),
        ).toBe(false);
      expect(
        surfaceWindow.arealAcceptSurfaceTicket({ ...ticket, scopedWsTicket: "refreshed" }),
      ).toBe(true);
      await vi.waitFor(() => expect(client.readsSnapshot().shell.state).toBe("fresh"));
      expect(messages.map((m) => m.method)).toEqual(["hello", method, "hello", method]);
      expect(messages[2].params.ticket).toBe("refreshed");
      expect(postMessage).toHaveBeenNthCalledWith(1, "hint:ready", origin);
      expect(postMessage).toHaveBeenNthCalledWith(2, "hint:reconnect", origin);
      expect(persist).not.toHaveBeenCalled();
      expect(pair).not.toHaveBeenCalled();
    } finally {
      client.close();
    }
  },
);
test("malformed scoped URLs fail before pairing while existing standalone URLs retain normal bootstrap", () => {
  expect(scopedRoute(new URL("/?surface=bots", origin))).toBeNull();
  for (const path of [
    "/settings?ticket=bad",
    "/tasks#fragment",
    "/trajectory",
    "/trajectory?threadId=t&projectId=p",
    "/trajectory?projectId=p&threadId=t%2D1",
    "/bots?surface=settings",
  ])
    expect(() => scopedRoute(new URL(path, origin))).toThrow();
});

test("only scoped clients accept the bound v2 envelope", () => {
  for (const row of vectors) {
    if (row.stage === "bootstrap")
      expect(() => readScopedV2Bootstrap(row.result, row.pageOrigin)).toThrow();
    if (row.name === "v2") {
      expect(readScopedV2Bootstrap(row.result, row.pageOrigin).scopedWsTicket).toBe("fixture");
      expect(() => readHostBootstrap({ ...row.result, ticket: "fixture" })).toThrow();
    }
  }
});

import test from "node:test";
import { readFileSync } from "node:fs";
import { RemoteConnection } from "@areal/remote-client";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const appRequire = createRequire(new URL("../app/package.json", import.meta.url));
const buildRequire = createRequire(
  new URL("../packages/browser-data/package.json", import.meta.url),
);
const { WebSocketServer } = appRequire("ws");
const { HostClient: NativeHostClient, hostEnvironment } = appRequire("@areal/client/node");
const { outputFiles } = await buildRequire("esbuild").build({
  entryPoints: [fileURLToPath(new URL("../packages/client/src/index.ts", import.meta.url))],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
});
const {
  HostClient,
  readHostBootstrap,
  beginSessionLoad,
  sessionLoadTiming,
  remoteReadConnection,
  commandOutcome,
} = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);

test("a local refusal and a lost Host write have distinct dispatch evidence", async (t) => {
  const client = new NativeHostClient();
  await assert.rejects(client.request("host.stop", {}), { notDispatched: true });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let writes = 0;
  client.socket = { write: () => writes++, destroy() {} };
  const pending = client.request("host.stop", { requestId: "original" });
  const read = client.request("host.operation", { requestId: "original" });
  t.mock.timers.tick(30000);
  await assert.rejects(pending, { transportCode: "HOST_REQUEST_TIMEOUT", submissionUnknown: true });
  await assert.rejects(read, (e) => !("submissionUnknown" in e) && !("notDispatched" in e));
  assert.equal(writes, 2);
});

test("native desktop negotiated frames accept fragmented history while ordinary Host frames stay bounded", () => {
  const result = "x".repeat(1024 * 1024 + 256);
  const bytes = Buffer.from(JSON.stringify({ version: 1, id: "large", result }) + "\n");
  const native = new NativeHostClient({ nativeDesktop: true });
  let received;
  native.pending.set("large", {
    resolve: (value) => {
      received = value;
    },
    reject: assert.fail,
  });
  native.receive(bytes.subarray(0, bytes.length - 1));
  assert.equal(native.pending.has("large"), true);
  native.receive(bytes.subarray(bytes.length - 1));
  assert.equal(received, result);
  const ordinary = new NativeHostClient();
  let rejected;
  ordinary.pending.set("large", {
    resolve: assert.fail,
    reject: (error) => {
      rejected = error;
    },
  });
  ordinary.receive(bytes.subarray(0, bytes.length - 1));
  assert.match(rejected.message, /exceeds/);
});

test("session latency ignores superseded reads and records each milestone once", () => {
  performance.clearMeasures("areal.session-load");
  beginSessionLoad("first");
  const original = sessionLoadTiming("first");
  original.mark("cache", false);
  beginSessionLoad("second");
  original.mark("response");
  assert.equal(sessionLoadTiming("first"), undefined);
  beginSessionLoad("first");
  original.mark("messagesPainted");
  const current = sessionLoadTiming("first");
  current.mark("cache", true);
  current.mark("projection");
  current.mark("projection");
  current.mark("messagesPainted");
  const entries = performance.getEntriesByName("areal.session-load");
  assert.equal(entries.filter((entry) => entry.detail.sample === original.sample).length, 2);
  const latest = entries.filter((entry) => entry.detail.sample === current.sample);
  assert.deepEqual(
    latest.map((entry) => entry.detail.stage),
    ["selected", "cache", "projection", "messagesPainted"],
  );
  assert.equal(latest.at(-1).detail.cache, "hit");
  assert.ok(latest.every((entry) => entry.duration >= 0));
  beginSessionLoad("");
  assert.equal(sessionLoadTiming("first"), undefined);
  performance.clearMeasures("areal.session-load");
});
const hostId = "ae883ffd-144b-4092-bb4c-c7b719bd9d06";
const generation = "dd6013a2-dfd2-42d5-afb9-f90e78af0dfe";
const origin = "areal-ui://app";
const status = {
  hostId,
  generation,
  state: "ready",
  projects: [],
  restartPending: false,
  stopIntent: false,
  capabilities: [],
};

test("focus and online events preserve an in-flight Host handshake", async () => {
  const events = new EventTarget();
  const signals = [];
  const rejectors = [];
  const client = new HostClient({
    origin,
    bootstrap: async () => {},
    events,
    transport: ({ signal }) => {
      signals.push(signal);
      return new Promise((_resolve, reject) => rejectors.push(reject));
    },
  });
  const connecting = client.retry();
  try {
    events.dispatchEvent(new Event("focus"));
    events.dispatchEvent(new Event("online"));
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, false);
  } finally {
    client.close();
    for (const reject of rejectors) reject(new Error("fixture closed"));
    await connecting;
  }
});

async function server(t, respond) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  const websocketUrl = `ws://127.0.0.1:${server.address().port}/host/socket`;
  server.on("connection", (socket, request) => {
    assert.equal(request.url, "/host/socket");
    socket.on("message", (bytes) => respond(socket, JSON.parse(bytes.toString())));
  });
  return { server, websocketUrl };
}

function waitState(client, predicate) {
  if (predicate(client.snapshot())) return Promise.resolve(client.snapshot());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error("Host state deadline"));
    }, 2000);
    const unsubscribe = client.subscribe(() => {
      const state = client.snapshot();
      if (!predicate(state)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(state);
    });
  });
}

test("client authenticates in first frame, reads actual WS status and refreshes ticket after disconnect", async (t) => {
  const frames = [];
  let ticket = 0;
  const { server: listener, websocketUrl } = await server(t, (socket, frame) => {
    frames.push(frame);
    if (frame.method === "hello") {
      assert.equal(frame.params.ticket, `private-ticket-${ticket}`);
      socket.send(
        JSON.stringify({
          version: 1,
          id: frame.id,
          result: {
            version: 1,
            hostId,
            generation,
            capabilities: [],
            negotiatedCapabilities: ["gui-read-v1"],
            connectionId: "connection",
            gatewayGeneration: generation,
          },
        }),
      );
    } else if (frame.method === "shell.subscribe") {
      socket.send(
        JSON.stringify({
          version: 1,
          id: frame.id,
          result: {
            connectionId: "connection",
            gatewayGeneration: generation,
            subscriptionId: "shell",
            sequence: 0,
            snapshot: { projects: [], navigation: [] },
          },
        }),
      );
    } else if (frame.method === "shell.unsubscribe") {
      socket.send(JSON.stringify({ version: 1, id: frame.id, result: { closed: true } }));
    } else {
      assert.equal(frame.method, "host.status");
      socket.send(JSON.stringify({ version: 1, id: frame.id, result: status }));
    }
  });
  const client = new HostClient({
    origin,
    bootstrap: async () => ({
      version: 1,
      hostId,
      generation,
      origin,
      websocketUrl,
      ticket: `private-ticket-${++ticket}`,
      expiresAt: Date.now() + 30_000,
    }),
  });
  t.after(() => client.close());
  client.retry();
  const first = await waitState(client, (state) => state.connection === "ready");
  assert.deepEqual(first.value, status);
  const reconnecting = waitState(client, (state) => state.freshness === "stale");
  for (const socket of listener.clients) socket.close();
  assert.deepEqual((await reconnecting).previous, status);
  await waitState(client, (state) => state.connection === "ready");
  assert.equal(ticket, 2);
  assert.deepEqual(
    frames
      .filter((frame) => ["hello", "host.status"].includes(frame.method))
      .map((frame) => frame.method),
    ["hello", "host.status", "hello", "host.status"],
  );
});

test("client refuses a changed Host generation and never exposes it as fresh", async (t) => {
  const { websocketUrl } = await server(t, (socket, frame) => {
    socket.send(
      JSON.stringify({
        version: 1,
        id: frame.id,
        result: { version: 1, hostId, generation: "other", capabilities: [] },
      }),
    );
  });
  const client = new HostClient({
    origin,
    bootstrap: async () => ({
      version: 1,
      hostId,
      generation,
      origin,
      websocketUrl,
      ticket: "private-ticket",
      expiresAt: Date.now() + 30_000,
    }),
  });
  t.after(() => client.close());
  client.retry();
  const result = await waitState(client, (state) => state.connection === "offline");
  assert.equal(result.freshness, "unavailable");
});

test("closed owner discards late bootstrap without opening another connection", async (t) => {
  let resolveBootstrap;
  const { server: listener, websocketUrl } = await server(t, () =>
    assert.fail("closed owner opened a socket"),
  );
  const bootstrap = new Promise((resolve) => {
    resolveBootstrap = resolve;
  });
  const client = new HostClient({ origin, bootstrap: () => bootstrap });
  client.retry();
  client.close();
  resolveBootstrap({
    version: 1,
    hostId,
    generation,
    origin,
    websocketUrl,
    ticket: "private-ticket",
    expiresAt: Date.now() + 30_000,
  });
  await bootstrap;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listener.clients.size, 0);
});

test("bootstrap rejects credentials in URL and foreign origins before opening transport", () => {
  const base = {
    version: 1,
    hostId,
    generation,
    origin,
    websocketUrl: "ws://127.0.0.1:12345/host/socket",
    ticket: "private-ticket",
    expiresAt: Date.now() + 30_000,
  };
  assert.equal(readHostBootstrap(base), base);
  for (const change of [
    { websocketUrl: base.websocketUrl + "?ticket=private-ticket" },
    { websocketUrl: "ws://user:secret@127.0.0.1:12345/host/socket" },
    { websocketUrl: "ws://example.com/host/socket" },
    { origin: "https://example.com" },
    { expiresAt: Date.now() - 1 },
  ])
    assert.throws(() => readHostBootstrap({ ...base, ...change }));
});

function waitReads(client, predicate) {
  if (predicate(client.readsSnapshot())) return Promise.resolve(client.readsSnapshot());
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      stop();
      reject(new Error("Host read state deadline"));
    }, 2000);
    const stop = client.subscribeReads(() => {
      const state = client.readsSnapshot();
      if (!predicate(state)) return;
      clearTimeout(deadline);
      stop();
      resolve(state);
    });
  });
}
const project = {
  projectId: "canonical-project",
  workspace: "/workspace",
  projectless: false,
  state: "ready",
  serviceGeneration: "core-1",
  summaries: {
    state: "fresh",
    items: [{ id: "thread", desktop: { archived: false }, name: "Native title" }],
  },
  attention: { state: "unknown" },
};
const nativeObservation = (threadId) => ({
  thread: {
    id: threadId,
    name: "Native title",
    turns: [
      {
        id: "turn1",
        status: "completed",
        items: [
          {
            id: "item1",
            type: "dynamicToolCall",
            arguments: { nested: ["untouched", 42] },
            media: [{ type: "image", source: "core-owned" }],
          },
        ],
      },
      {
        id: "turn2",
        status: "inProgress",
        items: [{ id: "item2", type: "agentMessage", text: "before" }],
      },
    ],
  },
  history: { snapshotId: "native-history", nextCursor: "opaque-core-cursor", complete: false },
  ownership: { sourceThreadId: "native-source" },
});
async function readServer(t, handler = () => false, options = {}) {
  let socket,
    shellSubscriptions = 0,
    sessionSubscriptions = 0,
    sessionSequence = 0;
  const frames = [];
  const envelope = (frame, result) =>
    socket.send(JSON.stringify({ version: 1, id: frame.id, result }));
  const identity = () => ({ connectionId: "read-connection", gatewayGeneration: generation });
  const sessionIdentity = (threadId) => ({
    ...identity(),
    projectId: project.projectId,
    serviceGeneration: "core-1",
    threadId,
    view: "conversation",
  });
  const nativePage = {
    snapshotId: "native-history",
    nextCursor: "next-core-cursor",
    complete: false,
    data: [
      {
        sourceThreadId: "source-thread",
        sourceTurnId: "source-turn",
        sourceItemId: "source-item",
        sourceTurnStatus: "completed",
        turn: { id: "source-turn" },
        item: {
          id: "source-item",
          type: "userMessage",
          content: [{ type: "image", data: "preserved" }],
        },
      },
    ],
  };
  const listener = await server(t, (connection, frame) => {
    socket = connection;
    frames.push(frame);
    if (
      handler({
        frame,
        reply: (result) => envelope(frame, result),
        reject: (error) => connection.send(JSON.stringify({ version: 1, id: frame.id, error })),
        sessionIdentity,
        frames,
      })
    )
      return;
    switch (frame.method) {
      case "hello":
        envelope(frame, {
          version: 1,
          hostId,
          generation,
          capabilities: [],
          negotiatedCapabilities: ["gui-read-v1"],
          ...identity(),
        });
        break;
      case "host.status":
        envelope(frame, status);
        break;
      case "shell.subscribe":
        envelope(frame, {
          ...identity(),
          subscriptionId: `shell-${++shellSubscriptions}`,
          sequence: 0,
          snapshot: { projects: [project], navigation: [] },
        });
        break;
      case "session.open":
        envelope(frame, {
          ...sessionIdentity(frame.params.threadId),
          subscriptionId: `session-${++sessionSubscriptions}`,
          sequence: 0,
          snapshot: nativeObservation(frame.params.threadId),
        });
        break;
      case "session.history":
        envelope(frame, {
          ...sessionIdentity(frame.params.threadId),
          subscriptionId: frame.params.subscriptionId,
          sequence: sessionSequence,
          page: nativePage,
        });
        break;
      case "subscription.close":
      case "shell.unsubscribe":
        envelope(frame, { closed: true });
        break;
      default:
        assert.fail(`Unexpected method ${frame.method}`);
    }
  });
  const client = new HostClient({
    ...options,
    origin,
    bootstrap: async () => ({
      version: 1,
      hostId,
      generation,
      origin,
      websocketUrl: listener.websocketUrl,
      ticket: "private-ticket",
      expiresAt: Date.now() + 30_000,
    }),
  });
  t.after(() => client.close());
  client.retry();
  await waitReads(client, (state) => state.shell.state === "fresh");
  return {
    client,
    frames,
    listener: listener.server,
    nativePage,
    send: (event) => {
      if (event.event === "session.updated") sessionSequence = event.sequence;
      socket.send(JSON.stringify({ version: 1, method: event.event, params: event }));
    },
  };
}

test("concurrent selection of the same conversation shares one subscription", async (t) => {
  const { client, frames } = await readServer(t);
  const target = { projectId: project.projectId, threadId: "thread" };
  await Promise.all([client.selectSession(target), client.selectSession(target)]);
  assert.equal(client.readsSnapshot().session.state, "fresh");
  await client.selectSession(target);
  assert.equal(frames.filter((frame) => frame.method === "session.open").length, 1);
  assert.equal(frames.filter((frame) => frame.method === "subscription.close").length, 0);
});

async function controlledSessionOpens(t, initialProject = project) {
  const opens = [];
  let currentProject = initialProject;
  let connection = 0;
  const client = new HostClient({
    origin,
    transport: async () => {
      const owner = { connectionId: `connection-${++connection}`, gatewayGeneration: generation };
      return {
        identity: { ...owner, hostId, hostGeneration: generation, sessionOpenAuto: true },
        transport: {
          close() {},
          async request(method, params, context) {
            if (method === "shell.subscribe")
              return {
                ...owner,
                subscriptionId: "shell",
                sequence: 0,
                snapshot: { projects: [currentProject], navigation: [] },
              };
            if (method !== "session.open") return { closed: true };
            const { resolve, reject, promise } = Promise.withResolvers();
            const subscriptionId = `open-${opens.length}`;
            opens.push({
              params,
              context,
              reject,
              reply: (extra) =>
                resolve({
                  ...owner,
                  subscriptionId,
                  sequence: 0,
                  projectId: currentProject.projectId,
                  serviceGeneration: currentProject.serviceGeneration,
                  threadId: params.threadId,
                  view: "conversation",
                  snapshot: nativeObservation(params.threadId),
                  ...extra,
                }),
            });
            return promise;
          },
        },
      };
    },
  });
  t.after(() => client.close());
  await client.retry();
  return {
    client,
    opens,
    target: { projectId: initialProject.projectId, threadId: "thread" },
    refresh: (next) => {
      currentProject = next;
      return client.refreshShell();
    },
  };
}

for (const fallback of ["persisted", "different generation", "live"]) {
  test(`live selection checks the auto baseline before sharing it: ${fallback}`, async (t) => {
    const { client, opens, target } = await controlledSessionOpens(t);
    const auto = client.selectSession({ ...target, mode: "auto" });
    let liveSettled = false;
    const live = client.selectSession({ ...target, mode: "live" }).then(() => {
      liveSettled = true;
    });
    assert.equal(opens.length, 1);
    assert.equal(opens[0].params.mode, "auto");
    opens[0].reply(
      fallback === "persisted"
        ? { access: { kind: "persisted", readOnly: true, snapshotId: "history" } }
        : fallback === "different generation"
          ? { serviceGeneration: "core-2" }
          : {},
    );
    await new Promise(setImmediate);
    if (fallback !== "live") {
      assert.equal(liveSettled, false);
      assert.equal(opens.length, 2);
      assert.equal(opens[1].params.mode, undefined);
      assert.equal(opens[1].context.serviceGeneration, "core-1");
      opens[1].reply();
    }
    await Promise.all([auto, live]);
    const session = client.readsSnapshot().session;
    assert.equal(session.state, "fresh");
    assert.equal(session.value.access, undefined);
    assert.equal(session.value.serviceGeneration, "core-1");
    assert.equal(session.value.subscriptionId, fallback === "live" ? "open-0" : "open-1");
    assert.equal(opens.length, fallback === "live" ? 1 : 2);
  });
}

test("auto selection recovers from a pinned read rejected by the next generation", async (t) => {
  const { client, opens, target } = await controlledSessionOpens(t);
  const live = client.selectSession({ ...target, mode: "live" });
  const auto = client.selectSession({ ...target, mode: "auto" });
  const results = Promise.allSettled([live, auto]);
  assert.equal(opens[0].context.serviceGeneration, "core-1");
  assert.equal(opens[0].params.mode, undefined);
  opens[0].reject({ code: "scheduleHostUnavailable" });
  await new Promise(setImmediate);
  assert.equal(opens.length, 2);
  assert.equal(opens[1].params.mode, "auto");
  opens[1].reply({ serviceGeneration: "core-2" });
  assert.deepEqual(
    (await results).map((result) => result.status),
    ["rejected", "fulfilled"],
  );
  assert.equal(client.readsSnapshot().session.value.serviceGeneration, "core-2");
});

for (const cloud of [false, true]) {
  for (const reconnect of [false, true]) {
    test(`ready shell keeps one auto open (cloud=${cloud}, reconnect=${reconnect})`, async (t) => {
      const ready = cloud
        ? { ...project, kind: "cloud", projectId: "cloud-session:src:ready" }
        : project;
      const { client, opens, target, refresh } = await controlledSessionOpens(t, {
        ...ready,
        state: "starting",
        serviceGeneration: undefined,
      });
      const first = client.selectSession({ ...target, mode: "auto", reconnect });
      await refresh(ready);
      assert.equal(client.readsSnapshot().shell.value.snapshot.projects[0].state, "ready");
      const joined = client.selectSession({ ...target, mode: "auto" });
      assert.equal(opens.length, 1);
      assert.equal(opens[0].params.mode, "auto");
      assert.equal(opens[0].params.reconnect, reconnect || undefined);
      opens[0].reply();
      await Promise.all([first, joined]);
      assert.equal(client.readsSnapshot().session.value.subscriptionId, "open-0");
    });
  }
}

for (const failureFirst of [false, true]) {
  test(`same-visit reconnect propagates its failure (failure first=${failureFirst})`, async (t) => {
    const { client, opens, target } = await controlledSessionOpens(t);
    const first = client.selectSession(target);
    const next = client.selectSession({ ...target, reconnect: true });
    const results = Promise.allSettled([first, next]);
    const cancel = () => opens[0].reject({ code: "RESYNC_REQUIRED" });
    const fail = () => opens[1].reject({ code: "RESOURCE_BUSY" });
    if (failureFirst) fail();
    else cancel();
    await new Promise(setImmediate);
    if (failureFirst) cancel();
    else fail();
    for (const result of await results)
      assert.deepEqual(result, { status: "rejected", reason: { code: "RESOURCE_BUSY" } });
  });
}

for (const boundary of ["navigation", "reconnect"]) {
  test(`cancelled selection cannot follow the next visit across ${boundary}`, async (t) => {
    const { client, opens, target } = await controlledSessionOpens(t);
    let settled = false;
    const first = client.selectSession(target).then(() => {
      settled = true;
    });
    let next;
    if (boundary === "navigation") {
      const other = client.selectSession({ ...target, threadId: "other" });
      next = client.selectSession(target);
      opens[1].reject({ code: "RESYNC_REQUIRED" });
      await other;
    } else {
      next = client.retry();
      await new Promise(setImmediate);
    }
    assert.equal(opens.length, boundary === "navigation" ? 3 : 2);
    opens[0].reject({ code: "RESYNC_REQUIRED" });
    await new Promise(setImmediate);
    assert.equal(settled, true);
    await first;
    opens.at(-1).reject({ code: "RESOURCE_BUSY" });
    if (boundary === "navigation") await assert.rejects(next, { code: "RESOURCE_BUSY" });
    else await next;
  });
}

test("reselecting a fresh conversation keeps the baseline visible and records a cache hit", async (t) => {
  const { client, frames } = await readServer(t);
  const target = { projectId: project.projectId, threadId: "thread" };
  await client.selectSession(target);
  beginSessionLoad(target.threadId);
  await client.selectSession(target);
  assert.equal(client.readsSnapshot().session.state, "fresh");
  assert.equal(frames.filter((frame) => frame.method === "session.open").length, 1);
  const timing = sessionLoadTiming(target.threadId);
  timing.mark("cache", true);
  assert.equal(performance.getEntriesByName("areal.session-load").at(-1)?.detail.cache, "hit");
});

test("UI restoration joins the selected conversation's automatic reconnect", async (t) => {
  const { client, frames, listener } = await readServer(t);
  const target = { projectId: project.projectId, threadId: "thread" };
  await client.selectSession(target);
  const oldShell = client.readsSnapshot().shell.value.subscriptionId;
  const restored = waitReads(
    client,
    (state) => state.shell.state === "fresh" && state.shell.value.subscriptionId !== oldShell,
  );
  for (const socket of listener.clients) socket.terminate();
  await restored;
  await client.selectSession(target);
  assert.equal(client.readsSnapshot().session.state, "fresh");
  assert.equal(frames.filter((frame) => frame.method === "session.open").length, 2);
  assert.equal(frames.filter((frame) => frame.method === "subscription.close").length, 0);
});

test("one WS multiplexes shell and native session; deltas retain native fields and untouched references", async (t) => {
  const { client, frames, listener, nativePage, send } = await readServer(t);
  await client.selectSession({ projectId: project.projectId, threadId: "thread" });
  const before = client.readsSnapshot().session.value;
  const unchangedTurn = before.snapshot.thread.turns[0];
  send({
    ...before,
    event: "session.updated",
    sequence: 1,
    snapshot: undefined,
    patch: {
      turns: [
        {
          id: "turn2",
          items: [{ id: "item2", value: { id: "item2", type: "agentMessage", text: "after" } }],
        },
      ],
    },
  });
  const after = (
    await waitReads(
      client,
      (state) => state.session.state === "fresh" && state.session.value.sequence === 1,
    )
  ).session.value;
  assert.equal(after.snapshot.thread.turns[0], unchangedTurn);
  assert.deepEqual(after.snapshot.thread.turns[0].items[0].arguments, {
    nested: ["untouched", 42],
  });
  assert.deepEqual(after.snapshot.thread.turns[0].items[0].media, [
    { type: "image", source: "core-owned" },
  ]);
  assert.equal(after.snapshot.thread.turns[1].items[0].text, "after");
  assert.deepEqual(after.snapshot.history, nativeObservation("thread").history);
  assert.deepEqual(
    await client.history({ view: "inherited", cursor: "opaque:core/source", maxBytes: 65536 }),
    nativePage,
  );
  const history = frames.find((frame) => frame.method === "session.history");
  assert.deepEqual(history.context, { projectId: project.projectId, serviceGeneration: "core-1" });
  assert.equal(history.params.cursor, "opaque:core/source");
  assert.equal(listener.clients.size, 1);
  assert.equal(frames.filter((frame) => frame.method === "hello").length, 1);
  assert.ok(
    frames.every(
      (frame) => !["connect", "project.ensure", "session.send", "command"].includes(frame.method),
    ),
  );
});

test("current sequence gaps resubscribe and ignore old subscription events", async (t) => {
  const { client, send, frames } = await readServer(t);
  await client.selectSession({ projectId: project.projectId, threadId: "thread" });
  const before = client.readsSnapshot().session.value;
  const transitions = [];
  const stop = client.subscribeReads(() => transitions.push(client.readsSnapshot().session.state));
  send({ ...before, event: "session.updated", sequence: 2, patch: { turns: [] } });
  const recovered = (
    await waitReads(
      client,
      (state) =>
        state.session.state === "fresh" &&
        state.session.value.subscriptionId !== before.subscriptionId,
    )
  ).session.value;
  assert.ok(transitions.includes("stale"));
  assert.equal(recovered.sequence, 0);
  const shell = client.readsSnapshot().shell.value;
  send({
    ...shell,
    event: "shell.updated",
    sequence: 2,
    delta: { projects: { upsert: [], remove: [] }, navigation: { upsert: [], remove: [] } },
  });
  await waitReads(
    client,
    (state) =>
      state.shell.state === "fresh" && state.shell.value.subscriptionId !== shell.subscriptionId,
  );
  const restoredShell = client.readsSnapshot().shell.value;
  send({
    ...restoredShell,
    event: "shell.invalidated",
    sequence: 1,
    error: { code: "SHELL_UNAVAILABLE", message: "refresh" },
  });
  await waitReads(
    client,
    (state) =>
      state.shell.state === "fresh" &&
      state.shell.value.subscriptionId !== restoredShell.subscriptionId,
  );
  send({
    ...before,
    event: "session.updated",
    sequence: 1,
    patch: {
      turns: [{ id: "turn2", items: [{ id: "item2", value: { id: "item2", text: "stale" } }] }],
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.readsSnapshot().session.value, recovered);
  assert.equal(frames.filter((frame) => frame.method === "shell.subscribe").length, 3);
  assert.equal(frames.filter((frame) => frame.method === "session.open").length, 2);
  stop();
});

test("an explicit shell refresh keeps the current catalog fresh until the new baseline arrives", async (t) => {
  const { client, frames } = await readServer(t);
  const shell = client.readsSnapshot().shell.value;
  const states = [];
  const stop = client.subscribeReads(() => states.push(client.readsSnapshot().shell.state));
  client.refreshShell();
  await waitReads(
    client,
    (state) =>
      state.shell.state === "fresh" && state.shell.value.subscriptionId !== shell.subscriptionId,
  );
  assert.ok(states.every((state) => state === "fresh"));
  assert.equal(frames.filter((frame) => frame.method === "shell.subscribe").length, 2);
  stop();
});

test("shell baseline recovery reopens the selected conversation for the new Core generation", async (t) => {
  for (const cause of ["gap", "invalidated"])
    await t.test(cause, async (t) => {
      let subscriptions = 0,
        opens = 0;
      const { client, send } = await readServer(t, ({ frame, reply, sessionIdentity }) => {
        if (frame.method === "shell.subscribe" && ++subscriptions > 1) {
          reply({
            connectionId: "read-connection",
            gatewayGeneration: generation,
            subscriptionId: `replacement-shell-${subscriptions}`,
            sequence: 0,
            snapshot: { projects: [{ ...project, serviceGeneration: "core-2" }], navigation: [] },
          });
          return true;
        }
        if (frame.method === "session.open") {
          reply({
            ...sessionIdentity(frame.params.threadId),
            serviceGeneration: frame.context.serviceGeneration,
            subscriptionId: `replacement-session-${++opens}`,
            sequence: 0,
            snapshot: nativeObservation(frame.params.threadId),
          });
          return true;
        }
        return false;
      });
      await client.selectSession({ projectId: project.projectId, threadId: "thread" });
      const shell = client.readsSnapshot().shell.value;
      send({
        ...shell,
        event: cause === "gap" ? "shell.updated" : "shell.invalidated",
        sequence: cause === "gap" ? 2 : 1,
        delta: { projects: { upsert: [], remove: [] }, navigation: { upsert: [], remove: [] } },
        error: { code: "RESYNC_REQUIRED", message: "Core changed" },
      });
      const recovered = await waitReads(
        client,
        (state) =>
          state.session.state === "fresh" && state.session.value.serviceGeneration === "core-2",
      );
      assert.equal(recovered.session.value.threadId, "thread");
      assert.equal(opens, 2);
    });
});

test("selection cancellation drops late native open and closes its subscription", async (t) => {
  let release, closed;
  const closedRequest = new Promise((resolve) => {
    closed = resolve;
  });
  const { client, frames } = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    if (
      frame.method === "subscription.close" &&
      frame.params.subscriptionId === "late-subscription"
    )
      closed();
    if (frame.method !== "session.open" || frame.params.threadId !== "slow") return false;
    release = () =>
      reply({
        ...sessionIdentity("slow"),
        subscriptionId: "late-subscription",
        sequence: 0,
        snapshot: nativeObservation("slow"),
      });
    return true;
  });
  const slow = client.selectSession({ projectId: project.projectId, threadId: "slow" });
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  await client.selectSession({ projectId: project.projectId, threadId: "current" });
  release();
  await slow;
  assert.equal(client.readsSnapshot().session.value.threadId, "current");
  await closedRequest;
  assert.ok(
    frames.some(
      (frame) =>
        frame.method === "subscription.close" &&
        frame.params.subscriptionId === "late-subscription",
    ),
  );
});

test("revisiting retains the sanitized display snapshot as stale until a new subscription baseline", async (t) => {
  let opens = 0,
    release;
  const { client, frames } = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    if (frame.method !== "session.open" || frame.params.threadId !== "thread") return false;
    if (++opens === 1) return false;
    release = () =>
      reply({
        ...sessionIdentity("thread"),
        subscriptionId: "revisited-subscription",
        sequence: 0,
        snapshot: nativeObservation("thread"),
      });
    return true;
  });
  const target = { projectId: project.projectId, threadId: "thread" };
  await client.selectSession(target);
  const before = client.readsSnapshot().session.value;
  await client.selectSession(null);
  const revisit = client.selectSession(target);
  const preview = client.readsSnapshot().session;
  assert.equal(preview.state, "stale");
  assert.equal(preview.value.cachedDisplay, true);
  assert.equal(preview.value.threadId, before.threadId);
  assert.equal(preview.value.subscriptionId, before.subscriptionId);
  assert.equal(preview.value.snapshot.thread.id, before.snapshot.thread.id);
  await assert.rejects(
    client.history({ view: "own", cursor: before.snapshot.history.nextCursor }),
    /unavailable/,
  );
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  release();
  await revisit;
  assert.equal(client.readsSnapshot().session.state, "fresh");
  assert.equal(client.readsSnapshot().session.value.subscriptionId, "revisited-subscription");
  assert.equal(client.readsSnapshot().session.value.cachedDisplay, undefined);
  assert.equal(frames.filter((frame) => frame.method === "session.history").length, 0);
});

test("left-session display snapshots expire after thirty minutes and evict the least recent beyond sixty-four", async (t) => {
  const { client } = await readServer(t);
  const target = (threadId) => ({ projectId: project.projectId, threadId });
  for (let index = 0; index < 66; ++index) await client.selectSession(target(`thread-${index}`));
  const transitions = [];
  const stop = client.subscribeReads(() => transitions.push(client.readsSnapshot().session));
  await client.selectSession(target("thread-0"));
  assert.equal(transitions[0].state, "loading");
  transitions.length = 0;
  await client.selectSession(target("thread-64"));
  assert.equal(transitions[0].state, "stale");
  assert.equal(transitions[0].value.cachedDisplay, true);
  assert.equal(transitions[0].value.threadId, "thread-64");
  await client.selectSession(null);
  transitions.length = 0;
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 30 * 60 * 1000 + 1);
  await client.selectSession(target("thread-64"));
  assert.equal(transitions[0].state, "loading");
  stop();
});

test("a new Core generation reuses the sanitized display preview as stale until the new generation baseline arrives", async (t) => {
  let core = "core-1";
  const { client, send } = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    if (frame.method !== "session.open") return false;
    reply({
      ...sessionIdentity(frame.params.threadId),
      serviceGeneration: core,
      subscriptionId: `session-${core}`,
      sequence: 0,
      snapshot: nativeObservation(frame.params.threadId),
    });
    return true;
  });
  const target = { projectId: project.projectId, threadId: "thread" };
  await client.selectSession(target);
  await client.selectSession(null);
  core = "core-2";
  const shell = client.readsSnapshot().shell.value;
  send({
    ...shell,
    event: "shell.updated",
    sequence: 1,
    delta: {
      projects: { upsert: [{ ...project, serviceGeneration: core }], remove: [] },
      navigation: { upsert: [], remove: [] },
    },
  });
  await waitReads(
    client,
    (state) => state.shell.state === "fresh" && state.shell.value.sequence === 1,
  );
  const transitions = [];
  const stop = client.subscribeReads(() => transitions.push(client.readsSnapshot().session));
  await client.selectSession(target);
  assert.equal(transitions[0].state, "stale");
  assert.equal(transitions[0].value.cachedDisplay, true);
  assert.equal(client.readsSnapshot().session.state, "fresh");
  assert.equal(client.readsSnapshot().session.value.serviceGeneration, core);
  assert.equal(client.readsSnapshot().session.value.cachedDisplay, undefined);
  stop();
});

test("a replacement Host never displays the previous Host cached conversation", async (t) => {
  let hostGeneration = "host-1",
    release;
  const client = new HostClient({
    origin,
    bootstrap: async () => assert.fail("Unused bootstrap"),
    transport: async () => {
      const host = hostGeneration;
      const identity = {
        hostId,
        hostGeneration: host,
        connectionId: `connection-${host}`,
        gatewayGeneration: host,
      };
      return {
        identity,
        transport: {
          close() {},
          async request(method, params) {
            const keys = {
              connectionId: identity.connectionId,
              gatewayGeneration: host,
              sequence: 0,
            };
            if (method === "shell.subscribe")
              return {
                ...keys,
                subscriptionId: `shell-${host}`,
                snapshot: { projects: [project], navigation: [] },
              };
            if (method === "session.open") {
              if (host === "host-2")
                await new Promise((resolve) => {
                  release = resolve;
                });
              return {
                ...keys,
                subscriptionId: `session-${host}`,
                projectId: project.projectId,
                serviceGeneration: "core-1",
                threadId: params.threadId,
                view: "conversation",
                snapshot: nativeObservation(params.threadId),
              };
            }
            return { closed: true };
          },
        },
      };
    },
  });
  t.after(() => client.close());
  client.retry();
  await waitReads(client, (state) => state.shell.state === "fresh");
  await client.selectSession({ projectId: project.projectId, threadId: "thread" });
  hostGeneration = "host-2";
  client.retry();
  await waitReads(
    client,
    (state) => state.shell.state === "fresh" && state.shell.value.subscriptionId === "shell-host-2",
  );
  assert.equal(client.readsSnapshot().session.state, "loading");
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  release();
  await waitReads(client, (state) => state.session.state === "fresh");
  assert.equal(client.readsSnapshot().session.value.subscriptionId, "session-host-2");
});

test("closing during the native handshake closes the in-progress socket", async (t) => {
  let observed;
  const hello = new Promise((resolve) => {
    observed = resolve;
  });
  const { websocketUrl } = await server(t, (socket, frame) => {
    assert.equal(frame.method, "hello");
    observed(socket);
  });
  const client = new HostClient({
    origin,
    bootstrap: async () => ({
      version: 1,
      hostId,
      generation,
      origin,
      websocketUrl,
      ticket: "private-ticket",
      expiresAt: Date.now() + 30_000,
    }),
  });
  client.retry();
  const socket = await hello;
  const closed = once(socket, "close");
  client.close();
  await closed;
  assert.equal(socket.readyState, socket.CLOSED);
});

test("stopped Core selection is unavailable without reconnecting or waking Core", async (t) => {
  const { client, frames, listener } = await readServer(t, ({ frame, reply }) => {
    if (frame.method !== "shell.subscribe") return false;
    reply({
      connectionId: "read-connection",
      gatewayGeneration: generation,
      subscriptionId: "stopped-shell",
      sequence: 0,
      snapshot: {
        projects: [{ ...project, state: "stopped", serviceGeneration: undefined }],
        navigation: [],
      },
    });
    return true;
  });
  await assert.rejects(
    client.selectSession({ projectId: project.projectId, threadId: "thread" }),
    /Core unavailable/,
  );
  assert.equal(client.snapshot().connection, "ready");
  assert.equal(client.readsSnapshot().shell.state, "fresh");
  assert.equal(client.readsSnapshot().session.state, "unavailable");
  assert.equal(listener.clients.size, 1);
  assert.deepEqual(
    frames.map((frame) => frame.method),
    ["hello", "host.status", "shell.subscribe"],
  );
});

test("native media chunks remain in one session and queue complete images without interleaving", async (t) => {
  const uriA = `areal://blob/${"a".repeat(64)}`,
    uriB = `areal://blob/${"b".repeat(64)}`;
  const bytes = Buffer.from("native-image-bytes");
  const reads = [];
  const { client } = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    if (frame.method !== "artifact.read") return false;
    const params = frame.params;
    reads.push({ uri: params.uri, offset: params.offset });
    const part = bytes.subarray(params.offset, Math.min(bytes.length, params.offset + 6));
    reply({
      ...sessionIdentity(params.threadId),
      subscriptionId: params.subscriptionId,
      sequence: 0,
      sourceThreadId: params.sourceThreadId ?? params.threadId,
      turnId: params.turnId,
      itemId: params.itemId,
      uri: params.uri,
      offset: params.offset,
      totalBytes: bytes.length,
      nextOffset: params.offset + part.length === bytes.length ? null : params.offset + part.length,
      mimeType: "image/png",
      base64: part.toString("base64"),
    });
    return true;
  });
  await client.selectSession({ projectId: project.projectId, threadId: "thread" });
  const [first, second] = await Promise.all([
    client.media({ uri: uriA, turnId: "turn", itemId: "item-a" }),
    client.media({ uri: uriB, turnId: "turn", itemId: "item-b" }),
  ]);
  assert.deepEqual(Buffer.from(first.bytes), bytes);
  assert.deepEqual(Buffer.from(second.bytes), bytes);
  assert.equal(first.mime, "image/png");
  assert.deepEqual(
    reads.map((read) => read.uri),
    [uriA, uriA, uriA, uriB, uriB, uriB],
  );
  assert.deepEqual(
    reads.map((read) => read.offset),
    [0, 6, 12, 0, 6, 12],
  );
});

test("aborting native media prevents additional chunk reads", async (t) => {
  const abort = new AbortController();
  let reads = 0;
  const uri = `areal://blob/${"a".repeat(64)}`;
  const { client } = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    if (frame.method !== "artifact.read") return false;
    ++reads;
    abort.abort();
    reply({
      ...sessionIdentity(frame.params.threadId),
      subscriptionId: frame.params.subscriptionId,
      sequence: 0,
      sourceThreadId: frame.params.threadId,
      turnId: "turn",
      itemId: "item",
      uri,
      offset: 0,
      totalBytes: 2,
      nextOffset: 1,
      mimeType: "image/png",
      base64: "YQ==",
    });
    return true;
  });
  await client.selectSession({ projectId: project.projectId, threadId: "thread" });
  await assert.rejects(client.media({ uri, turnId: "turn", itemId: "item" }, abort.signal), {
    name: "AbortError",
  });
  assert.equal(reads, 1);
});

test("native media retains generic binary MIME and accepts an empty Core blob", async (t) => {
  const data = Buffer.from("%PDF-1.7\nopaque-document");
  const uri = `areal://blob/${"c".repeat(64)}`,
    emptyUri = `areal://blob/${"d".repeat(64)}`;
  const { client } = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    if (frame.method !== "artifact.read") return false;
    const params = frame.params,
      bytes = params.uri === uri ? data : Buffer.alloc(0);
    reply({
      ...sessionIdentity(params.threadId),
      subscriptionId: params.subscriptionId,
      sequence: 0,
      sourceThreadId: params.sourceThreadId ?? params.threadId,
      turnId: params.turnId,
      itemId: params.itemId,
      uri: params.uri,
      offset: 0,
      totalBytes: bytes.length,
      nextOffset: null,
      mimeType: params.uri === uri ? "application/pdf" : "application/octet-stream",
      base64: bytes.toString("base64"),
    });
    return true;
  });
  await client.selectSession({ projectId: project.projectId, threadId: "thread" });
  const binary = await client.media({
    uri,
    turnId: "turn",
    itemId: "document",
    sourceThreadId: "inherited-source",
  });
  assert.equal(binary.mime, "application/pdf");
  assert.deepEqual(Buffer.from(binary.bytes), data);
  const empty = await client.media({ uri: emptyUri, turnId: "turn", itemId: "empty" });
  assert.equal(empty.mime, "application/octet-stream");
  assert.equal(empty.bytes.length, 0);
});

const uploadUri = `areal://blob/${"a".repeat(64)}`;
function uploadReply(params) {
  const receivedBytes = params.offset + Buffer.from(params.base64, "base64").length;
  return {
    uploadId: params.uploadId,
    receivedBytes,
    ...(receivedBytes === params.sizeBytes && {
      attachment: { uri: uploadUri, mimeType: "text/plain", sizeBytes: receivedBytes },
    }),
  };
}

test("loopback stop distinguishes a socket closing before send from an ambiguous Host reply", async (t) => {
  const { client, frames } = await readServer(
    t,
    ({ frame, reply, reject }) => {
      if (frame.method === "hello") {
        reply({
          version: 1,
          hostId,
          generation,
          negotiatedCapabilities: ["gui-read-v1", "gui-write-v1"],
          gatewayGeneration: generation,
          connectionId: "read-connection",
          writeMethods: ["turn.stop"],
          writeLimits: {},
        });
        return true;
      }
      if (frame.method !== "turn.stop") return false;
      reject({ code: "FORBIDDEN", message: "grant revoked" });
      return true;
    },
    { writes: true },
  );
  const stop = () =>
    client.command("turn.stop", project.projectId, { threadId: "thread", expectedTurnId: "turn2" });
  assert.equal(client.writable("turn.stop"), true);
  const closing = t.mock.getter(WebSocket.prototype, "readyState", () => WebSocket.CLOSING);
  await assert.rejects(stop(), { outcome: { kind: "noMutation" } });
  assert.equal(closing.mock.callCount(), 1);
  assert.equal(
    frames.some((frame) => frame.method === "turn.stop"),
    false,
  );
  closing.mock.restore();
  const sent = await stop();
  assert.equal(sent.admissionState, "unknown");
  assert.deepEqual(
    frames.filter((frame) => frame.method === "turn.stop").map((frame) => frame.commandId),
    [sent.commandId],
  );
});

test("loopback upload distinguishes a CLOSING socket before any send from an unsent retry of a dispatched final block", async (t) => {
  const RealSocket = globalThis.WebSocket;
  const closing = new WeakSet();
  const sends = [];
  let browser;
  const readyState = Object.getOwnPropertyDescriptor(RealSocket.prototype, "readyState").get;
  t.mock.getter(RealSocket.prototype, "readyState", function () {
    return closing.has(this) ? RealSocket.CLOSING : readyState.call(this);
  });
  const send = RealSocket.prototype.send;
  t.mock.method(RealSocket.prototype, "send", function (data) {
    const frame = JSON.parse(data);
    if (frame.method === "hello") browser = this;
    if (frame.method === "attachment.upload") sends.push(frame.params);
    return send.call(this, data);
  });
  let deliveryUnavailable = false;
  const { client, frames } = await readServer(
    t,
    ({ frame, reply, reject }) => {
      if (frame.method === "hello") {
        reply({
          version: 1,
          hostId,
          generation,
          negotiatedCapabilities: ["gui-read-v1", "gui-write-v1"],
          gatewayGeneration: generation,
          connectionId: "read-connection",
          writeMethods: ["attachment.upload"],
          writeLimits: { uploadChunkBytes: 4 },
        });
        return true;
      }
      if (frame.method !== "attachment.upload") return false;
      if (deliveryUnavailable) {
        closing.add(browser);
        reject({ code: "CORE_UNAVAILABLE", message: "receipt temporarily unavailable" });
      } else reply(uploadReply(frame.params));
      return true;
    },
    { writes: true },
  );
  const upload = () =>
    client.upload(project.projectId, "thread", new TextEncoder().encode("abc"), "text/plain");
  closing.add(browser);
  await assert.rejects(upload(), { clientCode: "DISCONNECTED", submissionUnknown: false });
  assert.equal(sends.length, 0);
  await client.retry();
  assert.equal((await upload()).uri, uploadUri);
  assert.equal(sends.length, 1);
  deliveryUnavailable = true;
  await assert.rejects(upload(), (error) => {
    assert.equal(error.submissionUnknown, true);
    assert.equal(error.cause.clientCode, "DISCONNECTED");
    assert.equal(error.cause.submissionUnknown, false);
    return true;
  });
  assert.equal(sends.length, 2);
  assert.equal(frames.filter((frame) => frame.method === "attachment.upload").length, 2);
});

async function uploadWire(t, onWrite) {
  let connection = 0;
  const wire = { generation: "core-1", calls: [] };
  const client = new HostClient({
    origin,
    bootstrap: async () => assert.fail("unused bootstrap"),
    transport: async () => {
      const identity = {
        hostId,
        hostGeneration: generation,
        connectionId: String(++connection),
        gatewayGeneration: generation,
        writeMethods: ["attachment.upload"],
        writeLimits: { uploadChunkBytes: 4 },
      };
      return {
        identity,
        transport: {
          close() {},
          async request(method) {
            return method === "shell.subscribe"
              ? {
                  connectionId: identity.connectionId,
                  gatewayGeneration: generation,
                  subscriptionId: "shell",
                  sequence: 0,
                  snapshot: {
                    projects: [{ ...project, serviceGeneration: wire.generation }],
                    navigation: [],
                  },
                }
              : { closed: true };
          },
          async write(method, params, context) {
            assert.equal(method, "attachment.upload");
            wire.calls.push({ params, context, connection: identity.connectionId });
            return onWrite(params, wire, client);
          },
        },
      };
    },
  });
  t.after(() => client.close());
  await client.retry();
  return {
    wire,
    upload: (text, id) =>
      client.upload(project.projectId, "thread", new TextEncoder().encode(text), "text/plain", id),
  };
}

test("attachment upload retries the identical block only on its original connection", async (t) => {
  const { wire, upload } = await uploadWire(t, (p, state) => {
    if (state.calls.length === 2)
      throw Object.assign(new Error("lost final reply"), { clientCode: "TIMEOUT" });
    return uploadReply(p);
  });
  assert.equal((await upload("abcdef")).uri, uploadUri);
  assert.equal(wire.calls.length, 3);
  assert.deepEqual(wire.calls[1], wire.calls[2]);
  assert.equal(wire.calls[0].params.uploadId, wire.calls[1].params.uploadId);
});

test("attachment upload preserves the caller's UUID in the canonical Host spelling", async (t) => {
  const { wire, upload } = await uploadWire(t, (p) => ({
    ...uploadReply(p),
    uploadId: p.uploadId.toLowerCase(),
  }));
  const id = "2ABC0000-0000-4000-8000-AABBCCDDEEFF";
  assert.equal((await upload("abcdef", id)).uri, uploadUri);
  assert.ok(wire.calls.every((call) => call.params.uploadId === id.toLowerCase()));
});

test("attachment upload recovers a committed receipt only with the same id after temporary Core unavailability", async (t) => {
  const { wire, upload } = await uploadWire(t, (p, state) => {
    if (state.calls.length === 1)
      throw Object.assign(new Error("cannot deliver yet"), {
        code: "CORE_UNAVAILABLE",
        submissionUnknown: true,
      });
    return uploadReply(p);
  });
  assert.equal((await upload("abc")).uri, uploadUri);
  assert.deepEqual(wire.calls[0], wire.calls[1]);
});

test("an upload rejected before Core admission leaves the draft retryable", async (t) => {
  for (const rejection of [
    { code: "RESOURCE_UNAVAILABLE" },
    { code: "CLOUD_DISCONNECTED", stage: "cloud_connect", submissionUnknown: false },
  ]) {
    const { wire, upload } = await uploadWire(t, (params, state) => {
      if (state.calls.length === 1) throw Object.assign(new Error(rejection.code), rejection);
      return uploadReply(params);
    });
    await assert.rejects(
      upload("abc"),
      (error) =>
        error.code === rejection.code &&
        error.stage === rejection.stage &&
        error.submissionUnknown !== true,
    );
    assert.equal(wire.calls.length, 1);
    assert.equal((await upload("abc")).uri, uploadUri);
    assert.equal(wire.calls.length, 2);
    assert.notEqual(wire.calls[0].params.uploadId, wire.calls[1].params.uploadId);
  }
});

test("attachment upload keeps the original identity and separates prefix failure from unknown submission", async (t) => {
  for (const scenario of [
    "prefix reconnect",
    "final reconnect",
    "late final generation",
    "prefix timeout",
    "two final timeouts",
    "timeout then rejection",
    "explicit unknown",
    "prefix explicit unknown",
    "prefix pending in full queue",
    "wrong final receipt",
    "explicit rejection",
    "unavailable final",
    "resync final",
    "grant revoked",
    "prefix grant revoked",
    "definite unavailable",
    "not sent",
  ]) {
    await t.test(scenario, async (t) => {
      const { wire, upload } = await uploadWire(t, async (p, state, client) => {
        const first = state.calls.length === 1;
        if (first && scenario.endsWith("reconnect")) {
          await client.retry();
          throw new Error("old connection closed");
        }
        if (first && scenario === "late final generation") {
          state.generation = "core-2";
          await client.refreshShell();
          return uploadReply(p);
        }
        if (scenario === "wrong final receipt")
          return { ...uploadReply(p), uploadId: crypto.randomUUID() };
        if (scenario === "unavailable final")
          throw Object.assign(new Error("Core unavailable"), { code: "CORE_UNAVAILABLE" });
        if (scenario === "definite unavailable")
          throw Object.assign(new Error("not admitted"), {
            code: "CORE_UNAVAILABLE",
            submissionUnknown: false,
          });
        if (scenario === "resync final")
          throw Object.assign(new Error("target changed"), { code: "RESYNC_REQUIRED" });
        if (scenario.endsWith("grant revoked"))
          throw Object.assign(new Error("grant revoked"), { code: "GRANT_CHANGED" });
        if (scenario === "explicit rejection" || (scenario === "timeout then rejection" && !first))
          throw Object.assign(new Error("rejected"), { code: "INVALID_PARAMS" });
        if (scenario === "not sent")
          throw Object.assign(new Error("local"), { code: "LOCAL_NOT_SENT" });
        if (scenario === "prefix pending in full queue")
          throw Object.assign(new Error("original upload may have been dispatched"), {
            code: "CAPACITY_EXCEEDED",
            reason: "commandQueueFull",
            submissionUnknown: true,
          });
        if (scenario.endsWith("explicit unknown"))
          throw Object.assign(new Error("original outcome unknown"), {
            code: "SUBMISSION_UNKNOWN",
          });
        if (scenario === "prefix timeout")
          throw Object.assign(new Error("paired timeout"), {
            code: "REQUEST_TIMEOUT",
            submissionUnknown: true,
          });
        throw Object.assign(new Error("lost reply"), { clientCode: "TIMEOUT" });
      });
      const unknown = ![
        "prefix reconnect",
        "prefix timeout",
        "explicit rejection",
        "not sent",
        "prefix grant revoked",
        "definite unavailable",
      ].includes(scenario);
      await assert.rejects(
        upload(scenario.startsWith("prefix") ? "abcdef" : "abc"),
        (e) => (e.submissionUnknown === true) === unknown,
      );
      assert.equal(
        wire.calls.length,
        [
          "prefix timeout",
          "two final timeouts",
          "timeout then rejection",
          "unavailable final",
        ].includes(scenario)
          ? 2
          : 1,
      );
      assert.ok(
        wire.calls.every((c) => c.connection === "1" && c.context.serviceGeneration === "core-1"),
      );
    });
  }
});

test("desktop writes negotiate gui-write-v1, carry the Gateway context and never resend after a lost reply", async (t) => {
  const frames = [];
  const { websocketUrl } = await server(t, (socket, frame) => {
    frames.push(frame);
    const reply = (result) => socket.send(JSON.stringify({ version: 1, id: frame.id, result }));
    if (frame.method === "hello")
      return reply({
        version: 1,
        hostId,
        generation,
        capabilities: [],
        negotiatedCapabilities: frame.params.capabilities,
        connectionId: "connection",
        gatewayGeneration: generation,
        writeMethods: ["session.send", "command.read", "attachment.upload"],
        writeLimits: {
          commandTextBytes: 65536,
          attachments: 16,
          uploadChunkBytes: 4,
          uploadBytes: 64,
        },
      });
    if (frame.method === "shell.subscribe")
      return reply({
        connectionId: "connection",
        gatewayGeneration: generation,
        subscriptionId: "shell",
        sequence: 0,
        snapshot: { projects: [project], navigation: [] },
      });
    if (frame.method === "host.status") return reply(status);
    if (frame.method === "session.send" && frame.params.text === "rejected")
      return socket.send(
        JSON.stringify({ version: 1, id: frame.id, error: { code: "TURN_BUSY", message: "busy" } }),
      );
    if (frame.method === "session.send" && frame.params.text === "lost") return socket.close();
    if (frame.method === "session.send")
      return reply({ admissionState: "accepted", turnId: "turn" });
    if (frame.method === "command.read")
      return reply({ commandId: frame.params.commandId, admissionState: "accepted" });
    if (frame.method === "attachment.upload") {
      const received = frame.params.offset + Buffer.from(frame.params.base64, "base64").length;
      return reply({
        uploadId: frame.params.uploadId,
        receivedBytes: received,
        ...(received === frame.params.sizeBytes && {
          attachment: { uri: uploadUri, mimeType: "text/plain", sizeBytes: received },
        }),
      });
    }
  });
  const client = new HostClient({
    origin,
    writes: true,
    bootstrap: async () => ({
      version: 1,
      hostId,
      generation,
      origin,
      websocketUrl,
      ticket: "private-ticket",
      expiresAt: Date.now() + 30_000,
    }),
  });
  t.after(() => client.close());
  client.retry();
  await waitReads(client, (state) => state.shell.state === "fresh");
  assert.deepEqual(frames[0].params.capabilities, [
    "gui-read-v1",
    "gui-write-v1",
    "deferredSendV1",
    "persistedHistoryV1",
    "sessionWatchPersistedV1",
    "sessionOpenAutoV1",
    "activationErrorV1",
    "conversationTextAppendV1",
  ]);
  assert.equal(client.writable("session.send"), true);
  assert.equal(client.writable("session.create"), false);
  const accepted = await client.command(
    "session.send",
    project.projectId,
    { threadId: "t", expectedConfigRevision: 1, text: "hi" },
    "8f0e1c1e-6b0e-4a7c-9a55-2f1f5c0d6c01",
  );
  assert.deepEqual(accepted, {
    admissionState: "accepted",
    turnId: "turn",
    commandId: "8f0e1c1e-6b0e-4a7c-9a55-2f1f5c0d6c01",
  });
  const sent = frames.find((frame) => frame.method === "session.send");
  assert.deepEqual(sent.context, {
    projectId: project.projectId,
    serviceGeneration: "core-1",
    gatewayGeneration: generation,
    grantRevision: 0,
  });
  assert.equal(sent.commandId, "8f0e1c1e-6b0e-4a7c-9a55-2f1f5c0d6c01");
  await assert.rejects(
    client.command("session.send", project.projectId, {
      threadId: "t",
      expectedConfigRevision: 1,
      text: "rejected",
    }),
    { code: "TURN_BUSY" },
  );
  const lost = await client.command("session.send", project.projectId, {
    threadId: "t",
    expectedConfigRevision: 1,
    text: "lost",
  });
  assert.equal(lost.admissionState, "unknown");
  assert.equal(frames.filter((frame) => frame.params?.text === "lost").length, 1);
  await waitState(client, (state) => state.connection === "ready");
  await waitReads(client, (state) => state.shell.state === "fresh");
  assert.deepEqual(await client.commandStatus(project.projectId, lost.commandId), {
    commandId: lost.commandId,
    admissionState: "accepted",
  });
  assert.equal(frames.filter((frame) => frame.params?.text === "lost").length, 1);
  const uploaded = await client.upload(
    project.projectId,
    "t",
    new TextEncoder().encode("0123456789"),
    "text/plain",
  );
  assert.deepEqual(uploaded, { uri: uploadUri, mimeType: "text/plain", sizeBytes: 10 });
  const chunks = frames.filter((frame) => frame.method === "attachment.upload");
  assert.deepEqual(
    chunks.map((frame) => [
      frame.params.offset,
      Buffer.from(frame.params.base64, "base64").toString(),
    ]),
    [
      [0, "0123"],
      [4, "4567"],
      [8, "89"],
    ],
  );
  assert.equal(new Set(chunks.map((frame) => frame.params.uploadId)).size, 1);
  assert.ok(chunks.every((frame) => frame.commandId === undefined));
  await assert.rejects(client.upload(project.projectId, "t", new Uint8Array(0), "text/plain"), {
    code: "ATTACHMENT_UNSUPPORTED",
  });
  await assert.rejects(client.upload(project.projectId, "t", new Uint8Array(65), "text/plain"), {
    code: "LIMIT_EXCEEDED",
  });
});

test("deferred recovery validates receipts and maps all phases to original operations", () => {
  const commandId = crypto.randomUUID();
  const base = {
    commandId,
    threadId: "thread",
    executionProjectId: "tree",
    storedAtMs: 10,
    receiptSequence: 1,
  };
  for (const [preparationPhase, admissionState] of Object.entries({
    stored: "pending",
    preparing: "pending",
    dispatching: "pending",
    unknown: "unknown",
    accepted: "accepted",
    rejected: "rejected",
    cancelled: "rejected",
  })) {
    const error = { code: "EXPIRED", message: "expired" };
    const result = commandOutcome(
      {
        ...base,
        preparationPhase,
        ...(preparationPhase === "accepted"
          ? { queueItemId: "queue" }
          : preparationPhase === "rejected"
            ? { error }
            : {}),
      },
      commandId,
    ).outcome;
    assert.equal(result?.admissionState, admissionState);
    assert.deepEqual(result.operation, {
      method: "turn/start",
      requestId: commandId,
      target: { kind: "thread", threadId: "thread" },
    });
    if (admissionState === "accepted") assert.equal(result.queueItemId, "queue");
    if (admissionState === "rejected") assert.ok(result.error.code);
    if (admissionState === "pending" || admissionState === "unknown")
      assert.equal(result.accepted, undefined);
  }
  for (const invalid of [
    { receiptSequence: -1 },
    { threadId: "" },
    { executionProjectId: "" },
    { queueItemId: "both" },
  ])
    assert.ok(
      commandOutcome(
        { ...base, preparationPhase: "accepted", turnId: "turn", ...invalid },
        commandId,
      ).errorCode,
    );
});

test("Noise negotiates deferred writes with the fixed RemoteReady method list and submit scope", async (t) => {
  const methods = JSON.parse(
    readFileSync(new URL("../../../schemas/areal-host-protocol-v1.json", import.meta.url), "utf8"),
  ).$defs.RemoteReady.properties.methods.items.enum;
  assert.equal(methods.length, 26);
  for (const submit of [false, true]) {
    const client = new HostClient({
      origin,
      writes: true,
      transport: async () =>
        remoteReadConnection(
          { request: async () => new Promise(() => {}) },
          {
            methods,
            negotiatedCapabilities: ["gui-read-v1", "gui-write-v1", "deferredSendV1"],
            capabilities: submit ? ["observe", "submit"] : ["observe"],
            connectionId: "conn",
            authorityHostId: hostId,
            hostGeneration: generation,
            gatewayGeneration: generation,
            grantRevision: 1,
            writeLimits: {},
          },
          { writes: true, close() {} },
        ),
    });
    t.after(() => client.close());
    client.retry();
    await waitReads(client, () => client.snapshot().connection === "ready");
    assert.equal(!!client.deferredCommands(), submit);
  }
});

test("Noise forwards negotiated command updates only", async () => {
  const conn = new RemoteConnection({ socket: {}, isCurrent: () => true });
  const events = [];
  const message = { event: "command.updated", receipt: { commandId: crypto.randomUUID() } };
  for (const negotiatedCapabilities of [[], ["deferredSendV1"]]) {
    conn.ready = { negotiatedCapabilities };
    await conn.receive([message], (event) => events.push(event));
  }
  assert.deepEqual(events, [message]);
});

for (const negotiated of [false, true]) {
  test("cold deferred command wire contract, negotiated=" + negotiated, async (t) => {
    const frames = [];
    const projectId = "logical";
    const commandId = crypto.randomUUID();
    const target = { executionProjectId: "worktree", threadId: "t" };
    const params = {
      ...target,
      draftRevision: 1,
      expectedConfigRevision: 0,
      text: "你好",
      model: { providerId: "p", modelId: "m" },
      parameters: { reasoningEffort: "high" },
      options: { permissionPreset: "ask" },
      attachments: [{ type: "file", url: "areal://blob/abc", name: "a", mimeType: "text/plain" }],
    };
    const stored = {
      ...target,
      commandId,
      preparationPhase: "stored",
      receiptSequence: 1,
      storedAtMs: 123,
    };
    const cancelled = { commandId, receiptSequence: 2, outcome: "cancelled" };
    let peer;
    let result = stored;
    const { websocketUrl } = await server(t, (socket, frame) => {
      peer = socket;
      const reply = (result) => socket.send(JSON.stringify({ version: 1, id: frame.id, result }));
      if (frame.method === "hello")
        return reply({
          version: 1,
          hostId,
          generation,
          capabilities: [],
          negotiatedCapabilities: negotiated
            ? frame.params.capabilities
            : ["gui-read-v1", "gui-write-v1"],
          connectionId: "connection",
          gatewayGeneration: generation,
          writeMethods: ["session.send", "session.sendDeferred", "command.read", "command.cancel"],
          writeLimits: {},
        });
      if (frame.method === "host.status") return reply(status);
      if (frame.method === "shell.subscribe")
        return reply({
          connectionId: "connection",
          gatewayGeneration: generation,
          subscriptionId: "shell",
          sequence: 0,
          snapshot: { projects: [], navigation: [] },
        });
      const { id, version, ...request } = frame;
      assert.ok(id);
      assert.equal(version, 1);
      frames.push(request);
      reply(frame.method === "command.cancel" ? cancelled : result);
    });
    const client = new HostClient({
      origin,
      writes: true,
      bootstrap: async () => ({
        version: 1,
        hostId,
        generation,
        origin,
        websocketUrl,
        ticket: "t",
        expiresAt: Date.now() + 30000,
      }),
    });
    t.after(() => client.close());
    client.retry();
    await waitReads(client, (state) => state.shell.state === "fresh");
    assert.equal(client.writable("session.send"), true);
    const api = client.deferredCommands();
    if (!negotiated) return assert.equal(api, undefined);
    assert.deepEqual(await api.send(projectId, commandId, params), stored);
    result = { ...stored, preparationPhase: "accepted", queueItemId: "q", receiptSequence: 2 };
    assert.deepEqual(await api.read(projectId, commandId, target), result);
    assert.deepEqual(await api.cancel(projectId, commandId, target), cancelled);
    const context = { projectId, gatewayGeneration: generation, grantRevision: 0 };
    assert.deepEqual(frames, [
      { method: "session.sendDeferred", params, context, commandId },
      { method: "command.read", params: { commandId }, context },
      { method: "command.cancel", params: target, context, commandId },
    ]);
    const closing = t.mock.getter(WebSocket.prototype, "readyState", () => WebSocket.CLOSING);
    try {
      await assert.rejects(api.send(projectId, crypto.randomUUID(), params), {
        submissionUnknown: false,
      });
    } finally {
      closing.mock.restore();
    }
    assert.equal(frames.length, 3);
    for (const admissionState of ["notFound", "unknown"])
      for (const submissionUnknown of [false, true]) {
        result = { commandId, admissionState, submissionUnknown };
        assert.deepEqual(await api.read(projectId, commandId, target), result);
      }
    for (const malformed of [
      { commandId: "other" },
      { submissionUnknown: "true" },
      { preparationPhase: "stored" },
    ]) {
      result = { commandId, admissionState: "notFound", submissionUnknown: false, ...malformed };
      await assert.rejects(api.read(projectId, commandId, target));
    }
    const events = [];
    const unwatch = api.watch(commandId, target, (event) => events.push(event));
    for (const receipt of [
      { ...stored, receiptSequence: -1 },
      { ...stored, threadId: "other" },
      stored,
    ])
      peer.send(
        JSON.stringify({
          version: 1,
          method: "command.updated",
          params: { event: "command.updated", receipt },
        }),
      );
    result = stored;
    assert.deepEqual(await api.read(projectId, commandId, target), stored);
    unwatch();
    assert.deepEqual(events, [stored]);
    for (const invalid of [
      { turnId: "too" },
      { threadId: "other" },
      { commandId: "wrong" },
      { storedAtMs: -1 },
      { receiptSequence: 1.5 },
      { error: {} },
      { preparationPhase: "rejected" },
    ]) {
      result = { ...stored, preparationPhase: "accepted", queueItemId: "q", ...invalid };
      await assert.rejects(api.read(projectId, commandId, target));
    }
  });
}

test("browser clients never offer gui-write-v1", async (t) => {
  let hello;
  const { websocketUrl } = await server(t, (socket, frame) => {
    if (frame.method === "hello") hello = frame;
    socket.close();
  });
  const client = new HostClient({
    origin,
    bootstrap: async () => ({
      version: 1,
      hostId,
      generation,
      origin,
      websocketUrl,
      ticket: "t",
      expiresAt: Date.now() + 30_000,
    }),
  });
  t.after(() => client.close());
  client.retry();
  await waitState(client, (state) => state.connection === "offline");
  assert.deepEqual(hello.params.capabilities, [
    "gui-read-v1",
    "persistedHistoryV1",
    "sessionWatchPersistedV1",
    "sessionOpenAutoV1",
    "activationErrorV1",
    "conversationTextAppendV1",
  ]);
  assert.equal(client.writable("session.send"), false);
});

test("watched sessions negotiate persisted history and replace it with the correct live generation", async (t) => {
  const connection = { connectionId: "read-connection", gatewayGeneration: generation };
  const target = { projectId: project.projectId, threadId: "child" };
  const fixture = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    if (frame.method === "hello") {
      reply({
        version: 1,
        hostId,
        generation,
        ...connection,
        capabilities: [],
        negotiatedCapabilities: ["gui-read-v1", "persistedHistoryV1", "sessionWatchPersistedV1"],
      });
      return true;
    }
    if (frame.method === "session.open") {
      reply({
        ...sessionIdentity(frame.params.threadId),
        serviceGeneration: "core-2",
        subscriptionId: "main",
        sequence: 0,
        snapshot: nativeObservation(frame.params.threadId),
      });
      return true;
    }
    if (frame.method !== "session.watch") return false;
    const persisted = frame.params.mode === "persisted";
    reply({
      ...sessionIdentity(frame.params.threadId),
      sequence: 0,
      subscriptionId: persisted ? "disk" : "live",
      serviceGeneration:
        frame.params.threadId === "wrong" ? "foreign" : frame.context.serviceGeneration,
      ...(persisted ? { access: { kind: "persisted", readOnly: true, snapshotId: "snap" } } : {}),
      snapshot: nativeObservation(frame.params.threadId),
    });
    return true;
  });
  const { client, frames, send } = fixture;
  const shell = (sequence, state, serviceGeneration) =>
    send({
      ...connection,
      subscriptionId: "shell-1",
      sequence,
      event: "shell.updated",
      delta: {
        projects: { upsert: [{ ...project, state, serviceGeneration }], remove: [] },
        navigation: { upsert: [], remove: [] },
      },
    });
  shell(1, "stopped", "core-1");
  await waitReads(client, ({ shell }) => shell.value.snapshot.projects[0].state === "stopped");
  const watch = () => client.watchedSnapshot().get("canonical-project:child");
  const release = client.watchSession(target);
  const capture = () => client.captureWatchedSession(target, watch);
  assert.equal((await capture()).value.access.readOnly, true);
  assert.equal(frames.filter((f) => f.method === "session.watch").length, 1);
  assert.equal(client.readsSnapshot().sessionTarget, undefined);
  await assert.rejects(
    client.captureWatchedSession({ ...target, threadId: "wrong" }, () =>
      assert.fail("foreign generation"),
    ),
  );
  shell(2, "starting", "core-2");
  await waitReads(client, ({ shell }) => shell.value.snapshot.projects[0].state === "starting");
  assert.equal(watch().value.subscriptionId, "disk");
  shell(3, "ready", "core-2");
  await waitReads(client, () => watch()?.value?.serviceGeneration === "core-2");
  assert.equal((await capture()).value.access, undefined);
  send({
    ...connection,
    ...target,
    serviceGeneration: "core-1",
    subscriptionId: "disk",
    sequence: 1,
    event: "session.invalidated",
  });
  await client.selectSession({ ...target, threadId: "elsewhere" });
  assert.equal(watch().value.subscriptionId, "live");
  assert.equal(watch().value.snapshot.thread.turns.length, 2);
  assert.deepEqual(
    frames
      .filter((f) => f.method === "session.watch" && f.params.threadId === "child")
      .map((f) => f.params.mode),
    ["persisted", undefined],
  );
  assert.ok(
    frames.some((f) => f.method === "subscription.close" && f.params.subscriptionId === "disk"),
  );
  release();
});

async function pendingPanelReads(t, limitFirstLive = false) {
  const pending = [];
  const diskRequested = Promise.withResolvers();
  const liveRequested = Promise.withResolvers();
  const disksClosed = Promise.withResolvers();
  let closed = 0;
  const connection = { connectionId: "read-connection", gatewayGeneration: generation };
  const { client, send, frames } = await readServer(
    t,
    ({ frame, reply, reject, sessionIdentity }) => {
      if (frame.method === "hello") {
        reply({
          version: 1,
          hostId,
          generation,
          ...connection,
          capabilities: [],
          negotiatedCapabilities: ["gui-read-v1", "persistedHistoryV1", "sessionWatchPersistedV1"],
        });
        return true;
      }
      if (
        frame.method === "subscription.close" &&
        frame.params.subscriptionId.startsWith("disk-") &&
        ++closed === 2
      )
        disksClosed.resolve();
      if (frame.method !== "session.watch") return false;
      const { threadId, mode } = frame.params;
      const persisted = mode === "persisted";
      const answer = () =>
        reply({
          ...sessionIdentity(threadId),
          serviceGeneration: persisted ? "core-1" : "core-2",
          subscriptionId: (persisted ? "disk-" : "live-") + threadId,
          sequence: 0,
          ...(persisted
            ? { access: { kind: "persisted", readOnly: true, snapshotId: "snap" } }
            : {}),
          snapshot: nativeObservation(threadId),
        });
      if (persisted) diskRequested.resolve();
      else liveRequested.resolve();
      if (persisted) pending.push(answer);
      else if (limitFirstLive) {
        limitFirstLive = false;
        reject({ code: "LIMIT_EXCEEDED", message: "close another watched conversation first" });
      } else answer();
      return true;
    },
  );
  let sequence = 0;
  const move = async (state) => {
    send({
      ...connection,
      subscriptionId: "shell-1",
      sequence: ++sequence,
      event: "shell.updated",
      delta: {
        projects: {
          upsert: [
            { ...project, state, serviceGeneration: state === "ready" ? "core-2" : undefined },
          ],
          remove: [],
        },
        navigation: { upsert: [], remove: [] },
      },
    });
    await waitReads(client, ({ shell }) => shell.value.snapshot.projects[0].state === state);
  };
  await move("stopped");
  const target = (threadId) => ({ threadId, projectId: project.projectId });
  const read = (id) => client.watchedSnapshot().get(project.projectId + ":" + id);
  const capture = (id) =>
    client.captureWatchedSession(target(id), () => read(id).value.subscriptionId);
  return {
    client,
    pending,
    frames,
    move,
    target,
    read,
    capture,
    diskRequested,
    liveRequested,
    disksClosed,
  };
}

test(
  "two loading panels upgrade once to live and ignore late persisted responses",
  { timeout: 3000 },
  async (t) => {
    const { client, pending, frames, move, target, read, capture, disksClosed } =
      await pendingPanelReads(t);
    const ids = ["side", "agent"];
    const release = ids.map((id) => client.watchSession(target(id)));
    const captured = Promise.all(ids.map(capture));
    await move("starting");
    await move("ready");
    await waitReads(client, () => ids.every((id) => read(id)?.state === "fresh"));
    assert.deepEqual(await captured, ["live-side", "live-agent"]);
    assert.equal(pending.length, 2);
    pending.forEach((answer) => answer());
    await disksClosed.promise;
    assert.equal(frames.filter((f) => f.method === "session.watch").length, 4);
    assert.deepEqual(
      ids.map((id) => read(id).value.subscriptionId),
      ["live-side", "live-agent"],
    );
    for (const id of ids)
      assert.ok(
        frames.some(
          (f) => f.method === "subscription.close" && f.params.subscriptionId === "disk-" + id,
        ),
      );
    release.forEach((stop) => stop());
  },
);

test("scheduled run captures the stopped baseline while the project starts", async (t) => {
  const { pending, move, capture, diskRequested } = await pendingPanelReads(t);
  const captured = capture("run");
  await move("starting");
  await diskRequested.promise;
  pending[0]();
  assert.equal(await captured, "disk-run");
});

test("live upgrade retries once after a superseded watch releases its slot", async (t) => {
  const { client, pending, frames, move, capture, target, read, liveRequested } =
    await pendingPanelReads(t, true);
  const release = client.watchSession(target("side"));
  const captured = capture("side");
  await move("ready");
  await liveRequested.promise;
  pending[0]();
  assert.equal(await captured, "live-side");
  assert.equal(read("side").state, "fresh");
  assert.equal(frames.filter((f) => f.method === "session.watch").length, 3);
  release();
});

test("watch uses the local and cloud conversation open deadlines", async (t) => {
  for (const [projectId, timeout] of [
    ["canonical-project", 35000],
    ["cloud-session:test", 150000],
  ]) {
    const { client } = await readServer(t, ({ frame, reply }) => {
      if (frame.method === "shell.subscribe") {
        reply({
          connectionId: "read-connection",
          gatewayGeneration: generation,
          subscriptionId: "shell-1",
          sequence: 0,
          snapshot: { projects: [{ ...project, projectId }], navigation: [] },
        });
        return true;
      }
      return frame.method === "session.watch";
    });
    const timer = t.mock.method(globalThis, "setTimeout");
    const release = client.watchSession({ projectId, threadId: "child" });
    const delays = timer.mock.calls.map((call) => call.arguments[1]);
    timer.mock.restore();
    release();
    client.close();
    assert.deepEqual(delays, [timeout]);
  }
});

test("a ready Core selection never reopens a persisted Store reader", async (t) => {
  let fixture;
  fixture = await readServer(t, ({ frame, reply }) => {
    if (frame.method === "hello") {
      reply({
        version: 1,
        hostId,
        generation,
        capabilities: [],
        negotiatedCapabilities: ["gui-read-v1", "persistedHistoryV1"],
        connectionId: "read-connection",
        gatewayGeneration: generation,
      });
      return true;
    }
    if (frame.method === "session.openPersisted") {
      [...fixture.listener.clients][0].send(
        JSON.stringify({
          version: 1,
          id: frame.id,
          error: { code: "RESOURCE_BUSY", message: "Host read request failed" },
        }),
      );
      return true;
    }
    return false;
  });
  await fixture.client.selectSession({
    projectId: project.projectId,
    threadId: "thread",
    persisted: true,
  });
  assert.equal(fixture.client.readsSnapshot().session.state, "fresh");
  assert.equal(fixture.frames.filter((f) => f.method === "session.openPersisted").length, 0);
  assert.equal(fixture.frames.filter((f) => f.method === "session.open").length, 1);
});

test("failed conversation reads keep the Host code for the detail view, not the message", async (t) => {
  let fixture;
  fixture = await readServer(t, ({ frame }) => {
    if (frame.method !== "session.open") return false;
    [...fixture.listener.clients][0].send(
      JSON.stringify({
        version: 1,
        id: frame.id,
        error: { code: "CORE_UNAVAILABLE", message: "Host read request failed" },
      }),
    );
    return true;
  });
  await assert.rejects(
    fixture.client.selectSession({ projectId: project.projectId, threadId: "thread" }),
  );
  const read = fixture.client.readsSnapshot().session;
  assert.equal(read.state, "unavailable");
  // 上屏文案按 code 取；错误码只作详情，不拼进 message。
  assert.doesNotMatch(read.error, /CORE_UNAVAILABLE|session\.open/);
});

test("a queue-full rejection keeps its message readable and its method and reason in the detail", async (t) => {
  let fixture;
  fixture = await readServer(t, ({ frame }) => {
    if (frame.method !== "session.open") return false;
    [...fixture.listener.clients][0].send(
      JSON.stringify({
        version: 1,
        id: frame.id,
        error: {
          code: "CAPACITY_EXCEEDED",
          message: "Host command failed",
          method: "session.open",
          reason: "commandQueueFull",
        },
      }),
    );
    return true;
  });
  await assert.rejects(
    fixture.client.selectSession({ projectId: project.projectId, threadId: "thread" }),
  );
  // 上屏文案由 code 决定；message 只承载 method 和队列原因，供“查看详情”使用。
  const failure = await fixture.client
    .selectSession({ projectId: project.projectId, threadId: "thread" })
    .catch((error) => error);
  assert.equal(failure.code, "CAPACITY_EXCEEDED");
  assert.equal(failure.method, "session.open");
  assert.equal(failure.reason, "commandQueueFull");
  assert.equal(failure.message, "同时进行的工作太多，请等一会儿再试。");
  assert.match(failure.detail, /session\.open/);
  assert.match(failure.detail, /commandQueueFull/);
  assert.doesNotMatch(failure.message, /CAPACITY_EXCEEDED|session\.open|commandQueueFull/);
});

test("idle hibernation transitions an open live session through stopping to persisted history without errors", async (t) => {
  let fixture;
  let shellSequence = 0;
  let openCount = 0;
  let persistedCount = 0;
  let currentServiceGeneration = project.serviceGeneration;
  fixture = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    if (frame.method === "hello") {
      reply({
        version: 1,
        hostId,
        generation,
        capabilities: [],
        negotiatedCapabilities: ["gui-read-v1", "persistedHistoryV1"],
        connectionId: "read-connection",
        gatewayGeneration: generation,
      });
      return true;
    }
    if (frame.method === "session.open") {
      openCount++;
      reply({
        ...sessionIdentity(frame.params.threadId),
        serviceGeneration: currentServiceGeneration,
        subscriptionId: `live-sub-${openCount}`,
        sequence: 0,
        snapshot: { thread: { id: frame.params.threadId, turns: [{ id: "t1", items: [] }] } },
      });
      return true;
    }
    if (frame.method === "session.openPersisted") {
      persistedCount++;
      reply({
        ...sessionIdentity(frame.params.threadId),
        serviceGeneration: project.serviceGeneration,
        subscriptionId: `persisted-sub-${persistedCount}`,
        sequence: 0,
        access: { kind: "persisted", readOnly: true, snapshotId: "snap-1" },
        snapshot: {
          thread: { id: frame.params.threadId, turns: [{ id: "t1", items: [] }] },
          access: { kind: "persisted", readOnly: true, snapshotId: "snap-1" },
        },
      });
      return true;
    }
    return false;
  });

  await fixture.client.selectSession({ projectId: project.projectId, threadId: "thread" });
  const observedSessions = [];
  const off = fixture.client.subscribeReads(() => {
    observedSessions.push(fixture.client.readsSnapshot().session);
  });
  t.after(off);

  const socket = [...fixture.listener.clients][0];
  const shellSub = fixture.client.readsSnapshot().shell.value.subscriptionId;
  const liveSub = fixture.client.readsSnapshot().session.value.subscriptionId;

  // 1) Host enters stopping: sends shell.updated first, then session.invalidated.
  socket.send(
    JSON.stringify({
      version: 1,
      method: "shell.updated",
      params: {
        connectionId: "read-connection",
        gatewayGeneration: generation,
        subscriptionId: shellSub,
        sequence: ++shellSequence,
        event: "shell.updated",
        delta: {
          projects: {
            upsert: [{ ...project, state: "stopping" }],
            remove: [],
          },
          navigation: { upsert: [], remove: [] },
        },
      },
    }),
  );
  socket.send(
    JSON.stringify({
      version: 1,
      method: "session.invalidated",
      params: {
        connectionId: "read-connection",
        gatewayGeneration: generation,
        subscriptionId: liveSub,
        projectId: project.projectId,
        serviceGeneration: project.serviceGeneration,
        threadId: "thread",
        view: "conversation",
        sequence: 1,
        event: "session.invalidated",
        error: { code: "RESYNC_REQUIRED", message: "resync" },
      },
    }),
  );

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(openCount, 1, "must not retry session.open while project is stopping");
  assert.equal(persistedCount, 0, "must wait for stopped before opening persisted history");
  assert.equal(fixture.client.readsSnapshot().session.state, "stale");
  assert.equal(fixture.client.readsSnapshot().session.error, undefined);

  // 2) Host finishes stopping -> state becomes stopped.
  socket.send(
    JSON.stringify({
      version: 1,
      method: "shell.updated",
      params: {
        connectionId: "read-connection",
        gatewayGeneration: generation,
        subscriptionId: shellSub,
        sequence: ++shellSequence,
        event: "shell.updated",
        delta: {
          projects: {
            upsert: [{ ...project, state: "stopped", serviceGeneration: undefined }],
            remove: [],
          },
          navigation: { upsert: [], remove: [] },
        },
      },
    }),
  );

  await waitReads(
    fixture.client,
    (reads) => reads.session.state === "fresh" && reads.session.value.access?.kind === "persisted",
  );
  assert.equal(openCount, 1);
  assert.equal(persistedCount, 1);

  // 3) User wakes project -> state becomes ready with new generation.
  currentServiceGeneration = "core-gen-2";
  socket.send(
    JSON.stringify({
      version: 1,
      method: "shell.updated",
      params: {
        connectionId: "read-connection",
        gatewayGeneration: generation,
        subscriptionId: shellSub,
        sequence: ++shellSequence,
        event: "shell.updated",
        delta: {
          projects: {
            upsert: [{ ...project, state: "ready", serviceGeneration: "core-gen-2" }],
            remove: [],
          },
          navigation: { upsert: [], remove: [] },
        },
      },
    }),
  );

  await waitReads(
    fixture.client,
    (reads) =>
      reads.session.state === "fresh" &&
      reads.session.value.serviceGeneration === "core-gen-2" &&
      reads.session.value.access === undefined,
  );
  assert.equal(openCount, 2);
  assert.equal(
    observedSessions.some((entry) => entry.state === "unavailable" || Boolean(entry.error)),
    false,
    `expected zero errors during hibernation lifecycle, observed: ${JSON.stringify(observedSessions)}`,
  );
});

test("history remains readable when a ready Core becomes stopped after selection", async (t) => {
  let shellReads = 0;
  const { client, frames } = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    if (frame.method === "hello") {
      reply({
        version: 1,
        hostId,
        generation,
        capabilities: [],
        negotiatedCapabilities: ["gui-read-v1", "persistedHistoryV1"],
        connectionId: "read-connection",
        gatewayGeneration: generation,
      });
      return true;
    }
    if (frame.method === "shell.subscribe") {
      reply({
        connectionId: "read-connection",
        gatewayGeneration: generation,
        subscriptionId: `shell-test-${++shellReads}`,
        sequence: 0,
        snapshot: {
          projects: [
            shellReads === 1
              ? project
              : { ...project, state: "stopped", serviceGeneration: undefined },
          ],
          navigation: [],
        },
      });
      return true;
    }
    if (frame.method === "session.openPersisted") {
      reply({
        ...sessionIdentity(frame.params.threadId),
        subscriptionId: "persisted-test",
        sequence: 0,
        access: { kind: "persisted", readOnly: true, snapshotId: "saved" },
        snapshot: nativeObservation(frame.params.threadId),
      });
      return true;
    }
    return false;
  });
  await client.selectSession({ projectId: project.projectId, threadId: "thread" });
  await client.refreshShell();
  const result = await waitReads(
    client,
    (s) => s.session.state === "fresh" && s.session.value.access?.kind === "persisted",
  );
  assert.equal(result.session.value.threadId, "thread");
  assert.equal(frames.filter((f) => f.method === "session.openPersisted").length, 1);
});

test("late cached history is scoped to the current selected thread", async (t) => {
  let resolveCache, failOpen;
  const cached = new Promise((resolve) => {
    resolveCache = resolve;
  });
  const { client } = await readServer(
    t,
    ({ frame }) => {
      if (frame.method === "session.open" && frame.params.threadId === "slow") {
        failOpen = true;
        return true;
      }
      return false;
    },
    { cache: { loadSession: () => cached } },
  );
  void client.selectSession({ projectId: project.projectId, threadId: "slow" }).catch(() => {});
  while (!failOpen) await new Promise((resolve) => setImmediate(resolve));
  await client.selectSession({ projectId: project.projectId, threadId: "current" });
  const current = client.readsSnapshot().session.value;
  resolveCache({ ...current, threadId: "slow" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.readsSnapshot().session.value.threadId, "current");
});

test("an asynchronous cache may restore only the selected conversation while its live read waits", async (t) => {
  let resolveCache;
  const pendingCache = new Promise((resolve) => {
    resolveCache = resolve;
  });
  const { client } = await readServer(
    t,
    ({ frame }) => frame.method === "session.open" && frame.params.threadId === "slow",
    { cache: { loadSession: () => pendingCache } },
  );
  await client.selectSession({ projectId: project.projectId, threadId: "baseline" });
  const baseline = client.readsSnapshot().session.value;
  void client.selectSession({ projectId: project.projectId, threadId: "slow" }).catch(() => {});
  resolveCache({ ...baseline, threadId: "slow" });
  const reads = await waitReads(
    client,
    (s) => s.session.state === "stale" && s.session.value.threadId === "slow",
  );
  assert.equal(reads.session.value.projectId, project.projectId);
});

test("persisted intent and live selection share the same ready Core subscription", async (t) => {
  const { client, frames } = await readServer(t);
  const target = { projectId: project.projectId, threadId: "thread" };
  await client.selectSession({ ...target, persisted: true });
  await client.selectSession(target);
  await client.selectSession({ ...target, persisted: true });
  assert.equal(frames.filter((frame) => frame.method === "session.open").length, 1);
  assert.equal(frames.filter((frame) => frame.method === "subscription.close").length, 0);
});

test("disconnected Cloud session opens atomically with mode auto and retains stale content without openPersisted on disconnect", async (t) => {
  const cloudId = "cloud-session:src:rec-1";
  let fixture;
  fixture = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    const base = sessionIdentity("cloud-thread");
    if (frame.method === "hello") {
      reply({
        version: 1,
        hostId,
        generation,
        capabilities: [],
        negotiatedCapabilities: ["gui-read-v1", "sessionOpenAutoV1"],
        connectionId: base.connectionId,
        gatewayGeneration: base.gatewayGeneration,
      });
      return true;
    }
    if (frame.method === "shell.subscribe") {
      reply({
        connectionId: base.connectionId,
        gatewayGeneration: base.gatewayGeneration,
        subscriptionId: "shell-sub",
        sequence: 0,
        snapshot: {
          projects: [
            {
              ...project,
              projectId: cloudId,
              kind: "cloud",
              state: "unavailable",
              serviceGeneration: undefined,
              summaries: {
                state: "cached",
                items: [
                  {
                    id: "cloud-thread",
                    desktop: { archived: false },
                    cloud: {
                      sessionId: "rec-1",
                      connected: false,
                      connectionState: "disconnected",
                      error: "Cloud 尚未连接",
                    },
                  },
                ],
              },
            },
          ],
          navigation: [],
        },
      });
      return true;
    }
    if (frame.method === "session.open") {
      assert.equal(frame.params.mode, "auto");
      reply({
        connectionId: base.connectionId,
        gatewayGeneration: base.gatewayGeneration,
        subscriptionId: "cloud-sub",
        sequence: 0,
        projectId: cloudId,
        serviceGeneration: "cloud-lease-1",
        threadId: "cloud-thread",
        view: "conversation",
        snapshot: { thread: { id: "cloud-thread", turns: [] } },
      });
      return true;
    }
    return false;
  });

  await fixture.client.selectSession({ projectId: cloudId, threadId: "cloud-thread" });
  const opened = fixture.client.readsSnapshot().session;
  assert.equal(opened.state, "fresh");
  assert.equal(opened.value.serviceGeneration, "cloud-lease-1");

  // 模拟云端连接建立后又收到 core_close_frame 断开：正文必须保留为 stale，且绝不调用 session.openPersisted。
  const { connectionId, gatewayGeneration } = opened.value;
  const pushShell = (sequence, nextState, nextGen) =>
    fixture.send({
      event: "shell.updated",
      connectionId,
      gatewayGeneration,
      subscriptionId: "shell-sub",
      sequence,
      delta: {
        projects: {
          upsert: [
            {
              ...project,
              projectId: cloudId,
              kind: "cloud",
              state: nextState,
              ...(nextGen ? { serviceGeneration: nextGen } : { serviceGeneration: undefined }),
              summaries: {
                state: nextState === "ready" ? "fresh" : "cached",
                items: [
                  {
                    id: "cloud-thread",
                    desktop: { archived: false },
                    cloud: {
                      sessionId: "rec-1",
                      connected: nextState === "ready",
                      connectionState: nextState === "ready" ? "connected" : "disconnected",
                      error: nextState === "ready" ? null : "Cloud 尚未连接",
                    },
                  },
                ],
              },
            },
          ],
          remove: [],
        },
        navigation: { upsert: [], remove: [] },
      },
    });
  pushShell(1, "ready", "cloud-lease-1");
  pushShell(2, "unavailable", undefined);
  fixture.send({
    event: "session.invalidated",
    connectionId,
    gatewayGeneration,
    subscriptionId: "cloud-sub",
    sequence: 1,
    projectId: cloudId,
    serviceGeneration: "cloud-lease-1",
    threadId: "cloud-thread",
    view: "conversation",
    error: { code: "RESYNC_REQUIRED", message: "连接已关闭" },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(fixture.client.readsSnapshot().session.state, "stale");
  assert.equal(fixture.client.readsSnapshot().session.value.threadId, "cloud-thread");
  assert.equal(fixture.client.readsSnapshot().session.failure?.code, "RESYNC_REQUIRED");
  assert.equal(fixture.frames.filter((f) => f.method === "session.openPersisted").length, 0);
});

test("Cloud explicit reconnect is one-shot across mid-flight shell updates, sequence gap re-observes, and older Host omits mode", async (t) => {
  const cloudId = "cloud-session:src:rec-reconnect";
  let fixture;
  let openCalls = 0;
  let resolveFirstReconnect;
  fixture = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    const base = sessionIdentity("cloud-thread");
    if (frame.method === "hello") {
      reply({
        version: 1,
        hostId,
        generation,
        capabilities: [],
        negotiatedCapabilities: ["gui-read-v1", "sessionOpenAutoV1"],
        connectionId: base.connectionId,
        gatewayGeneration: base.gatewayGeneration,
      });
      return true;
    }
    if (frame.method === "shell.subscribe") {
      reply({
        connectionId: base.connectionId,
        gatewayGeneration: base.gatewayGeneration,
        subscriptionId: "shell-sub",
        sequence: 0,
        snapshot: {
          projects: [
            {
              ...project,
              projectId: cloudId,
              kind: "cloud",
              state: "unavailable",
              serviceGeneration: undefined,
              summaries: { state: "cached", items: [] },
            },
          ],
          navigation: [],
        },
      });
      return true;
    }
    if (frame.method === "session.open") {
      openCalls += 1;
      if (openCalls === 1) {
        assert.equal(frame.params.mode, "auto");
        assert.equal(frame.params.reconnect, true);
        resolveFirstReconnect = () =>
          reply({
            connectionId: base.connectionId,
            gatewayGeneration: base.gatewayGeneration,
            subscriptionId: "cloud-sub-1",
            sequence: 0,
            projectId: cloudId,
            serviceGeneration: "cloud-lease-1",
            threadId: "cloud-thread",
            view: "conversation",
            snapshot: { thread: { id: "cloud-thread", turns: [] } },
          });
        return true;
      }
      assert.equal(frame.params.mode, "auto");
      assert.equal(frame.params.reconnect, undefined);
      reply({
        connectionId: base.connectionId,
        gatewayGeneration: base.gatewayGeneration,
        subscriptionId: `cloud-sub-${openCalls}`,
        sequence: 0,
        projectId: cloudId,
        serviceGeneration: "cloud-lease-1",
        threadId: "cloud-thread",
        view: "conversation",
        snapshot: { thread: { id: "cloud-thread", turns: [] } },
      });
      return true;
    }
    return false;
  });

  const reconnecting = fixture.client.selectSession({
    projectId: cloudId,
    threadId: "cloud-thread",
    mode: "auto",
    reconnect: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(openCalls, 1);

  // 重连进行中收到 starting -> ready 目录推送，以及非强制的重复 selectSession，都必须合并到同一次重连，绝不二次发 reconnect。
  const conn = fixture.client.snapshot().identity;
  const pushCloudShell = (sequence, state, serviceGeneration) =>
    fixture.send({
      event: "shell.updated",
      connectionId: conn.connectionId,
      gatewayGeneration: conn.gatewayGeneration,
      subscriptionId: "shell-sub",
      sequence,
      delta: {
        projects: {
          upsert: [
            {
              ...project,
              projectId: cloudId,
              kind: "cloud",
              state,
              ...(serviceGeneration ? { serviceGeneration } : { serviceGeneration: undefined }),
              summaries: { state: "fresh", items: [] },
            },
          ],
          remove: [],
        },
        navigation: { upsert: [], remove: [] },
      },
    });
  pushCloudShell(1, "starting", undefined);
  pushCloudShell(2, "ready", "cloud-lease-1");
  const joined = fixture.client.selectSession({
    projectId: cloudId,
    threadId: "cloud-thread",
    mode: "auto",
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(openCalls, 1);

  resolveFirstReconnect();
  await Promise.all([reconnecting, joined]);
  assert.equal(fixture.client.readsSnapshot().session.state, "fresh");

  // 健康的 Cloud 会话遇到序号缺口（sequence=3 != 0+1）时必须主动重新观察，不能卡死在 stale。
  fixture.send({
    event: "session.updated",
    connectionId: conn.connectionId,
    gatewayGeneration: conn.gatewayGeneration,
    subscriptionId: "cloud-sub-1",
    sequence: 3,
    projectId: cloudId,
    serviceGeneration: "cloud-lease-1",
    threadId: "cloud-thread",
    view: "conversation",
    patch: [],
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(openCalls, 2);
  assert.equal(fixture.client.readsSnapshot().session.state, "fresh");
  assert.equal(fixture.client.readsSnapshot().session.value.subscriptionId, "cloud-sub-2");

  // 旧版 Host 未协商 sessionOpenAutoV1 时，客户端不得发送 mode/reconnect 字段。
  const olderHost = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    if (frame.method === "session.open") {
      assert.equal("mode" in frame.params, false);
      assert.equal("reconnect" in frame.params, false);
      reply({
        ...sessionIdentity(frame.params.threadId),
        subscriptionId: "older-sub",
        sequence: 0,
        snapshot: nativeObservation(frame.params.threadId),
      });
      return true;
    }
    return false;
  });
  await olderHost.client.selectSession({
    projectId: project.projectId,
    threadId: "thread",
    mode: "auto",
  });
  assert.equal(olderHost.client.readsSnapshot().session.state, "fresh");
});

test("local session.invalidated arriving before shell.updated reconciles stopping state without surfacing a transient error", async (t) => {
  let shellPhase = "ready";
  let openAttempts = 0;
  let fixture;
  fixture = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    const base = sessionIdentity("thread");
    if (frame.method === "hello") {
      reply({
        version: 1,
        hostId,
        generation,
        capabilities: [],
        negotiatedCapabilities: ["gui-read-v1", "persistedHistoryV1"],
        connectionId: base.connectionId,
        gatewayGeneration: base.gatewayGeneration,
      });
      return true;
    }
    if (frame.method === "shell.subscribe") {
      reply({
        connectionId: base.connectionId,
        gatewayGeneration: base.gatewayGeneration,
        subscriptionId: `shell-${shellPhase}`,
        sequence: 0,
        snapshot: {
          projects: [
            {
              ...project,
              state: shellPhase,
              serviceGeneration: shellPhase === "ready" ? "core-1" : undefined,
            },
          ],
          navigation: [],
        },
      });
      return true;
    }
    if (frame.method === "session.open") {
      openAttempts += 1;
      if (openAttempts === 1) {
        reply({
          ...base,
          subscriptionId: "sub-live",
          sequence: 0,
          snapshot: nativeObservation("thread"),
        });
        return true;
      }
      // 模拟 Core 已进入 stopping，目录尚未送达，Host 返回 scheduleHostUnavailable。
      [...fixture.listener.clients][0].send(
        JSON.stringify({
          version: 1,
          id: frame.id,
          error: { code: "scheduleHostUnavailable", message: "Core is stopping" },
        }),
      );
      return true;
    }
    if (frame.method === "session.openPersisted") {
      reply({
        ...base,
        serviceGeneration: "core-1",
        subscriptionId: "sub-persisted",
        sequence: 0,
        access: { kind: "persisted", readOnly: true, snapshotId: "snap-1" },
        snapshot: nativeObservation("thread"),
      });
      return true;
    }
    return false;
  });

  await fixture.client.selectSession({ projectId: project.projectId, threadId: "thread" });
  const opened = fixture.client.readsSnapshot().session;
  assert.equal(opened.state, "fresh");
  let observedError;
  const unsub = fixture.client.subscribeReads(() => {
    const state = fixture.client.readsSnapshot().session;
    if (state.state === "stale" && (state.error || state.failure)) {
      observedError = state.error ?? state.failure?.code;
    }
  });
  t.after(unsub);

  // Core 已进入 stopping，但 session.invalidated 先于 shell.updated 到达。
  shellPhase = "stopping";
  fixture.send({
    event: "session.invalidated",
    connectionId: opened.value.connectionId,
    gatewayGeneration: opened.value.gatewayGeneration,
    subscriptionId: opened.value.subscriptionId,
    sequence: 1,
    projectId: project.projectId,
    serviceGeneration: opened.value.serviceGeneration,
    threadId: "thread",
    view: "conversation",
    error: { code: "RESYNC_REQUIRED", message: "resync" },
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(observedError, undefined);
  assert.equal(fixture.client.readsSnapshot().session.state, "stale");
});

test("structured Cloud read failure preserves code, stage, diagnosticId, and detail on readsSnapshot", async (t) => {
  const cloudId = "cloud-session:src:rec-err";
  let fixture;
  fixture = await readServer(t, ({ frame, reply, sessionIdentity }) => {
    const base = sessionIdentity("cloud-thread");
    if (frame.method === "hello") {
      reply({
        version: 1,
        hostId,
        generation,
        capabilities: [],
        negotiatedCapabilities: ["gui-read-v1", "sessionOpenAutoV1"],
        connectionId: base.connectionId,
        gatewayGeneration: base.gatewayGeneration,
      });
      return true;
    }
    if (frame.method === "shell.subscribe") {
      reply({
        connectionId: base.connectionId,
        gatewayGeneration: base.gatewayGeneration,
        subscriptionId: "shell-sub",
        sequence: 0,
        snapshot: {
          projects: [
            {
              ...project,
              projectId: cloudId,
              kind: "cloud",
              state: "unavailable",
              serviceGeneration: undefined,
              summaries: { state: "cached", items: [] },
            },
          ],
          navigation: [],
        },
      });
      return true;
    }
    if (frame.method === "session.open") {
      [...fixture.listener.clients][0].send(
        JSON.stringify({
          version: 1,
          id: frame.id,
          error: {
            code: "CLOUD_AUTH_REJECTED",
            message: "云端凭据验证未通过，请检查 Cloud 设置中的地址与令牌。",
            stage: "cloud_connect",
            detail: "HTTP 401",
            diagnosticId: "a1b2c3d4",
            retryable: false,
          },
        }),
      );
      return true;
    }
    return false;
  });

  await assert.rejects(
    () => fixture.client.selectSession({ projectId: cloudId, threadId: "cloud-thread" }),
    (error) => {
      assert.equal(error.code, "CLOUD_AUTH_REJECTED");
      assert.equal(error.stage, "cloud_connect");
      assert.equal(error.diagnosticId, "a1b2c3d4");
      assert.match(error.detail, /HTTP 401/);
      assert.match(error.detail, /#a1b2c3d4/);
      return true;
    },
  );
  const reads = fixture.client.readsSnapshot();
  assert.equal(reads.session.state, "unavailable");
  assert.equal(reads.session.failure.code, "CLOUD_AUTH_REJECTED");
  assert.equal(reads.session.failure.stage, "cloud_connect");
  assert.equal(reads.session.failure.diagnosticId, "a1b2c3d4");
  assert.equal(reads.session.failure.retryable, false);
});

test("hostEnvironment forwards non-secret shell, SSH agent and unrestricted runtime vars while stripping secrets", () => {
  const sourceEnv = {
    HOME: "/home/dev",
    PATH: "/usr/local/bin:/usr/bin:/bin",
    TMPDIR: "/tmp/fixture-tmp",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    TERM: "xterm-256color",
    SHELL: "/bin/sh",
    USER: "dev",
    LOGNAME: "dev",
    SSH_AUTH_SOCK: "/tmp/fixture-ssh-agent.sock",
    RUSTUP_HOME: "/home/dev/.rustup",
    CARGO_HOME: "/home/dev/.cargo",
    PYTHONPATH: "/workspace/python",
    CONDA_PREFIX: "/opt/conda/envs/agent",
    VIRTUAL_ENV: "",
    JAVA_HOME: "x".repeat(4097),
    GOPATH: "/home/dev/go\0bad",
    OPENAI_API_KEY: "sk-secret-must-not-leak",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    GITHUB_TOKEN: "ghp_secret",
    AREAL_CORE_CONFIG_HOME: "/tmp/config-home",
    AREAL_HARNESS_CONFIG: "/tmp/override.toml",
    AREAL_HARNESS_HOME: "/tmp/ignored-home",
    AREAL_STAGED_RUNTIME_CACHE: "/tmp/runtime",
    AREAL_STAGED_RUNTIME_CHANNEL: "beta",
    AREAL_HARNESS_SERVICE_HOME: "/tmp/ignored-service-home",
  };
  const env = hostEnvironment("/home/dev/.areal", sourceEnv);

  assert.equal(env.AREAL_CORE_CONFIG_HOME, "/tmp/config-home");
  assert.equal(env.AREAL_STAGED_RUNTIME_CHANNEL, "beta");
  assert.equal(env.AREAL_STAGED_RUNTIME_CACHE, "/tmp/runtime");
  assert.equal(env.AREAL_HARNESS_HOME, "/home/dev/.areal");
  assert.equal(env.AREAL_HARNESS_SERVICE_HOME, "/home/dev/.areal");
  assert.equal(env.SSH_AUTH_SOCK, "/tmp/fixture-ssh-agent.sock");
  assert.equal(env.USER, "dev");
  assert.equal(env.LOGNAME, "dev");
  assert.equal(env.SHELL, "/bin/sh");
  assert.equal(env.TERM, "xterm-256color");
  assert.equal(env.LC_ALL, "en_US.UTF-8");
  assert.equal(env.RUSTUP_HOME, "/home/dev/.rustup");
  assert.equal(env.CARGO_HOME, "/home/dev/.cargo");
  assert.equal(env.PYTHONPATH, "/workspace/python");
  assert.equal(env.CONDA_PREFIX, "/opt/conda/envs/agent");

  assert.equal("VIRTUAL_ENV" in env, false, "empty runtime vars must be omitted");
  assert.equal("JAVA_HOME" in env, false, "oversized (>4096) runtime vars must be omitted");
  assert.equal("GOPATH" in env, false, "NUL-containing vars must be omitted");
  assert.equal("OPENAI_API_KEY" in env, false, "model secrets must never enter Host process env");
  assert.equal("ANTHROPIC_API_KEY" in env, false);
  assert.equal("GITHUB_TOKEN" in env, false, "task credentials must not enter Host process env");
  assert.equal("AREAL_HARNESS_CONFIG" in env, false);
});

test("desktop browser close preserves the busy reason and diagnostic reference", async (t) => {
  let transport;
  await readServer(
    t,
    ({ frame, reply, reject }) => {
      if (frame.method === "hello") {
        reply({
          version: 1,
          hostId,
          generation,
          connectionId: "read-connection",
          gatewayGeneration: generation,
          negotiatedCapabilities: ["gui-read-v1", "gui-write-v1", "browserServiceV1"],
          writeMethods: ["browser.close"],
          writeLimits: {},
        });
        return true;
      }
      if (frame.method !== "browser.close") return false;
      reject({ code: "CONTROL_BUSY", message: "Host command failed", diagnosticId: "c450706f" });
      return true;
    },
    {
      writes: true,
      browserChannel: {
        connect(value) {
          transport = value;
        },
      },
    },
  );
  await assert.rejects(
    transport.write(
      "browser.close",
      { scope: "page", userIntent: true },
      { projectId: project.projectId, serviceGeneration: "core-1" },
      crypto.randomUUID(),
    ),
    (error) => {
      assert.equal(error.code, "CONTROL_BUSY");
      assert.match(error.message, /浏览器.*稍后/);
      assert.match(error.detail, /CONTROL_BUSY.*browser.close.*#c450706f/);
      return true;
    },
  );
});

test("staged desktop owner rejects missing negotiation and mismatched executable evidence", () => {
  const { DesktopHostOwner } = appRequire("@areal/client/node");
  const owner = new DesktopHostOwner();
  const previous = process.env.AREAL_STAGED_RUNTIME_CACHE;
  try {
    owner.target = {
      pid: 42,
      generation: "generation",
      home: "home",
      hostId: "id",
      version: "0.1.35",
      bundleDigest: "b".repeat(64),
    };
    const hello = {
      pid: 42,
      capabilities: [],
      stagedRuntime: true,
      executableVersion: "0.1.35",
      bundleDigest: owner.target.bundleDigest,
    };
    const client = {
      hello,
      generation: "generation",
      home: "home",
      hostId: "id",
      identity: { pid: 42, executableVersion: "0.1.35", executableDigest: "a".repeat(64) },
    };
    assert.throws(() => owner.assertOwned(client), { code: "HOST_IDENTITY_CHANGED" });
    Object.assign(hello, {
      capabilities: ["runtimeMetadataV1"],
      stagedRuntime: true,
      bundleDigest: "b".repeat(64),
      executableDigest: "c".repeat(64),
      executableVersion: "0.1.35",
      runtimeVersion: "0.1.35",
    });
    assert.throws(() => owner.assertOwned(client), { code: "HOST_IDENTITY_CHANGED" });
    hello.executableDigest = client.identity.executableDigest;
    owner.target.executableDigest = hello.executableDigest;
    owner.assertOwned(client);
    client.identity.executableVersion = "0.1.34";
    assert.throws(() => owner.assertOwned(client), { code: "HOST_IDENTITY_CHANGED" });
  } finally {
    if (previous === undefined) delete process.env.AREAL_STAGED_RUNTIME_CACHE;
    else process.env.AREAL_STAGED_RUNTIME_CACHE = previous;
  }
});

test("desktop delegates ownership, staging and lease checks to a single ensure-running command", async (t) => {
  const { DesktopHostOwner } = appRequire("@areal/client/node");
  const { mkdtemp, writeFile, readFile, rm, realpath } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const home = await realpath(await mkdtemp(join((await import("node:os")).tmpdir(), "owner-")));
  t.after(() => rm(home, { force: true, recursive: true }));
  const binary = join(home, "areal"),
    marker = join(home, "args");
  const owner = new DesktopHostOwner(undefined, () => false);
  const target = {
    home,
    generation: "g",
    hostId: "id",
    managed: false,
    pid: 42,
    version: "0.1.35",
    bundleDigest: "d".repeat(64),
    executableDigest: "a".repeat(64),
  };
  const script = (reply) =>
    writeFile(
      binary,
      `#!/bin/sh
echo "$*" >> "${marker}"
echo '${reply}'
`,
      { mode: 0o700 },
    );
  const client = {
    ...target,
    connect() {},
    close() {},
    identity: {
      pid: 42,
      executableVersion: target.version,
      executableDigest: target.executableDigest,
    },
    hello: {
      pid: 42,
      capabilities: ["runtimeMetadataV1"],
      stagedRuntime: true,
      runtimeVersion: target.version,
      executableVersion: target.version,
      executableDigest: target.executableDigest,
      bundleDigest: target.bundleDigest,
    },
  };
  await script(JSON.stringify({ outcome: "attached", target }));
  await owner.connect(client, home, binary);
  assert.equal(owner.authenticated, true);
  assert.match(
    await readFile(marker, "utf8"),
    /^host ensure-running --json --timeout-ms \d+ --attach-only\n$/,
  );
  client.hello.bundleDigest = "e".repeat(64);
  await assert.rejects(owner.connect(client, home, binary), { code: "HOST_IDENTITY_CHANGED" });
  assert.equal(owner.authenticated, false);
  await script("{");
  await assert.rejects(owner.connect(client, home, binary), SyntaxError);
  await script("null");
  await assert.rejects(owner.connect(client, home, binary), /Invalid Host lifecycle/);
});

test("a stale attachment cannot accept a replacement after CLI approval", async () => {
  const { DesktopHostOwner } = appRequire("@areal/client/node");
  const owner = new DesktopHostOwner();
  owner.target = { home: "/home", hostId: "host", generation: "g", pid: 17, version: "1" };
  const client = {
    ...owner.target,
    identity: { pid: 17, executableVersion: "1" },
    hello: { pid: 17, executableVersion: "1" },
  };
  owner.assertOwned(client);
  for (const change of [
    { generation: "new" },
    { hostId: "other" },
    { home: "/other" },
    { hello: { ...client.hello, pid: 18 } },
  ])
    assert.throws(() => owner.assertOwned({ ...client, ...change }), {
      code: "HOST_IDENTITY_CHANGED",
    });
});

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import {
  ISOLATED_HOME_ENV_KEYS,
  createIsolatedDevEnv,
  parseIsolatedDevArgs,
  verifyIsolatedHostIdentity,
} from "../scripts/dev-with-isolated-host.mjs";

let releaseNativeParentCalls = [];
let confirmSurfaceParentResult = true;

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === "areal-nsh-native") {
      return {
        shortCircuit: true,
        url:
          "data:text/javascript," +
          encodeURIComponent(`
            export class SessionBridge {
              static confirmSurfaceParent(handle, conn) { return globalThis.__nshTestHooks.confirmSurfaceParent(handle, conn); }
              static releaseNativeParent(handle) { globalThis.__nshTestHooks.releaseNativeParent(handle); }
              static async localSettings() { return "[]"; }
              sendReceipt() { return "{}"; }
            }
            export class MarkdownDocument { update(t) { return { blocks: [] }; } append(t) { return { blocks: [] }; } }
            export class ModeAWindow { static assetPort() { return 1; } register() { return "m"; } arm() { return true; } revoke() {} }
          `),
      };
    }
    if (name === "websocket") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const connect = undefined;",
      };
    }
    if (name === "nsh") {
      return {
        shortCircuit: true,
        url:
          "data:text/javascript," +
          encodeURIComponent(`
            export function signal(initial) {
              let current = initial;
              const fn = () => current;
              fn.set = (next) => { current = next; };
              fn.update = (updater) => { current = updater(current); };
              return fn;
            }
            export function untracked(fn) { return fn(); }
            export const Storage = {};
            export const keymap = { bind: () => () => {} };
          `),
      };
    }
    if (name === "nsh/desktop") {
      return {
        shortCircuit: true,
        url:
          "data:text/javascript," +
          encodeURIComponent(`
            export const Window = { get: () => undefined };
            export const focusedWindow = () => undefined;
            export const windows = () => [];
          `),
      };
    }
    if (name.startsWith(".")) {
      if (name.endsWith(".json")) {
        return next(name, {
          ...context,
          importAttributes: { ...context.importAttributes, type: "json" },
        });
      }
      if (!/\.[cm]?[jt]sx?$/.test(name)) {
        return next(name + ".ts", context);
      }
    }
    return next(name, context);
  },
});

globalThis.__nshTestHooks = {
  confirmSurfaceParent: () => confirmSurfaceParentResult,
  releaseNativeParent: (handle) => releaseNativeParentCalls.push(handle),
};

const { createOrdinaryHostWsAdapter } = await import("../transports/localHostTransport.ts");
const { createScopedDomainTransport } = await import("../shared/domainTransport.ts");
const { createFeatureI18n, uiLocale } = await import("../shared/i18n.ts");
const { WindowFocusGuard } = await import("../shared/focusGuard.ts");
const { createScopedSlotContext } = await import("../shared/slotContext.ts");
const { parseFeatureRegistryManifest, resolveDeclarativeSlots } = await import(
  "../shared/slotRegistry.ts"
);
hooks.deregister();

function makeHexTicket(index) {
  return String(index).padStart(64, "a");
}

function createFakeHostServer({
  hostId = "host-isolated-1",
  generation = "gen-1",
  negotiateDomainsV1 = true,
  scopes = ["observe", "submit", "approve", "manage"],
  projects = [{ projectId: "proj-a", serviceGeneration: "svc-a-1" }],
} = {}) {
  const consumedTickets = new Set();
  const mintedTickets = new Set();
  const frames = [];
  let connectionCounter = 0;
  let activeDeliver = null;
  let nextSubSeq = 0;
  const domainStore = new Map();

  function mintNativeParentTicket(parentIndex) {
    const ticket = makeHexTicket(parentIndex);
    mintedTickets.add(ticket);
    return {
      nativeParent: `native-parent-${parentIndex}`,
      localCapabilities: ["nativeDesktopV2", "browserNativeV1", "stopOperations", "lifecycleV2"],
      origin: "http://127.0.0.1:41999",
      websocketUrl: "ws://127.0.0.1:41999/host/socket",
      hostId,
      generation,
      ticket,
      principal: "local-desktop",
    };
  }

  async function openSocket(_url, _opts) {
    let closed = false;
    const queue = [];
    let reader = null;
    const connId = `conn-${++connectionCounter}`;

    const deliver = (payload) => {
      if (reader) {
        const resolve = reader;
        reader = null;
        resolve(payload);
      } else {
        queue.push(payload);
      }
    };
    activeDeliver = deliver;

    return {
      closeCode: null,
      read() {
        if (queue.length > 0) return Promise.resolve(queue.shift());
        if (closed) return Promise.resolve(null);
        return new Promise((resolve) => {
          reader = resolve;
        });
      },
      async close() {
        if (closed) return;
        closed = true;
        if (activeDeliver === deliver) activeDeliver = null;
        deliver(null);
      },
      async write(raw) {
        const frame = JSON.parse(raw);
        frames.push(frame);
        const { id, method, params } = frame;
        if (method === "hello") {
          const secret = params?.ticket;
          if (!mintedTickets.has(secret) || consumedTickets.has(secret)) {
            deliver(
              JSON.stringify({
                version: 1,
                id,
                error: { code: "UNAUTHORIZED", message: "Single-use ticket invalid or replayed" },
              }),
            );
            return;
          }
          consumedTickets.add(secret);
          deliver(
            JSON.stringify({
              version: 1,
              id,
              result: {
                version: 1,
                transport: "loopback",
                hostId,
                generation,
                gatewayGeneration: generation,
                connectionId: connId,
                scopes,
                methods: ["session.open", "shell.subscribe"],
                writeMethods: ["session.send", "session.create", "command.read"],
                negotiatedCapabilities: [
                  "gui-read-v1",
                  "gui-write-v1",
                  "sessionOpenAutoV1",
                  "conversationTextAppendV1",
                  "surfaceV2",
                  ...(negotiateDomainsV1 ? ["domainsV1"] : []),
                ],
              },
            }),
          );
          return;
        }
        if (method === "shell.subscribe") {
          deliver(
            JSON.stringify({
              version: 1,
              id,
              result: {
                connectionId: connId,
                gatewayGeneration: generation,
                subscriptionId: `shell-${connId}`,
                sequence: 0,
                snapshot: { projects, navigation: [] },
              },
            }),
          );
          return;
        }
        if (method === "domain._ping.echo") {
          deliver(
            JSON.stringify({
              version: 1,
              id,
              result: { message: params.message, hostGeneration: generation },
            }),
          );
          return;
        }
        if (method === "domain._ping.get") {
          const key = `${frame.context?.projectId}:${params.key}`;
          const entry = domainStore.get(key) ?? { value: null, revision: 0 };
          deliver(
            JSON.stringify({
              version: 1,
              id,
              result: { key: params.key, value: entry.value, revision: entry.revision },
            }),
          );
          return;
        }
        if (method === "domain._ping.set") {
          if (params.simulatePayloadConflict) {
            deliver(
              JSON.stringify({
                version: 1,
                id,
                error: {
                  code: "CONFLICT",
                  reason: "payloadConflict",
                  message: "Payload digest mismatch for existing commandId",
                  commandId: frame.commandId,
                  submissionUnknown: false,
                },
              }),
            );
            return;
          }
          if (params.dropBeforeReply) {
            const key = `${frame.context?.projectId}:${params.key}`;
            domainStore.set(key, {
              value: params.value,
              revision: 1,
              commandId: frame.commandId,
            });
            // Simulate socket drop before reply reaches client!
            await this.close();
            return;
          }
          const key = `${frame.context?.projectId}:${params.key}`;
          const nextRev = (domainStore.get(key)?.revision ?? 0) + 1;
          domainStore.set(key, {
            value: params.value,
            revision: nextRev,
            commandId: frame.commandId,
            ...(typeof params.wirePayloadSha256 === "string"
              ? { payloadSha256: params.wirePayloadSha256 }
              : {}),
          });
          deliver(
            JSON.stringify({
              version: 1,
              id,
              result: { key: params.key, value: params.value, revision: nextRev },
            }),
          );
          return;
        }
        if (method === "domain.receipt") {
          let matched = null;
          for (const [k, v] of domainStore.entries()) {
            if (v.commandId === params.commandId && k.startsWith(`${frame.context?.projectId}:`)) {
              matched = { key: k.split(":")[1], ...v };
            }
          }
          deliver(
            JSON.stringify({
              version: 1,
              id,
              result: matched
                ? {
                    commandId: params.commandId,
                    admissionState: "accepted",
                    submissionUnknown: false,
                    domain: "_ping",
                    method: "set",
                    target: matched.key,
                    ...(matched.payloadSha256 !== undefined
                      ? { payloadSha256: matched.payloadSha256 }
                      : {}),
                    result: {
                      key: matched.key,
                      value: matched.value,
                      revision: matched.revision,
                    },
                  }
                : {
                    commandId: params.commandId,
                    admissionState: "notFound",
                    submissionUnknown: true,
                  },
            }),
          );
          return;
        }
        if (method === "domain._ping.watch") {
          const subId = `00000000-0000-4000-8000-${String(++nextSubSeq).padStart(12, "0")}`;
          if (params.pushEarlyDeltaBeforeBaselineReturn) {
            deliver(
              JSON.stringify({
                version: 1,
                method: "domain.event",
                params: {
                  event: "domain.event",
                  subscriptionId: subId,
                  domain: "_ping",
                  method: "watch",
                  hostGeneration: generation,
                  serviceGeneration: frame.context?.serviceGeneration,
                  seq: 2,
                  replaceable: false,
                  payload: { key: params.key, value: "early-delta", revision: 2 },
                },
              }),
            );
          }
          deliver(
            JSON.stringify({
              version: 1,
              id,
              result: {
                subscriptionId: subId,
                domain: "_ping",
                method: "watch",
                hostGeneration: generation,
                serviceGeneration: frame.context?.serviceGeneration,
                baselineSeq: 1,
                snapshot: { key: params.key, value: "baseline", revision: 1 },
              },
            }),
          );
          return;
        }
        if (method === "domain.unsubscribe") {
          deliver(JSON.stringify({ version: 1, id, result: { closed: true } }));
        }
      },
    };
  }

  return {
    frames,
    consumedTickets,
    mintNativeParentTicket,
    openSocket,
    push(frame) {
      activeDeliver?.(JSON.stringify(frame));
    },
    forceDropSocket() {
      activeDeliver?.(null);
      activeDeliver = null;
    },
  };
}

test("LoopbackWsTransport enforces closed domainsV1 wire envelopes, baseline-before-delta ordering, replaceable coalescing, and seq-gap invalidation", async (t) => {
  releaseNativeParentCalls = [];
  const server = createFakeHostServer();
  let parentSeq = 0;
  const host = createOrdinaryHostWsAdapter(
    () => server.mintNativeParentTicket(++parentSeq),
    server.openSocket,
    { expectedHostId: "host-isolated-1", requireNativeParent: true },
  );
  t.after(() => host.close());
  await host.subscribeShell(() => {});

  const dt = host.domainTransport;
  assert.equal(dt.getConnectionState().phase, "connected");
  assert.equal(dt.getConnectionState().domainsV1Negotiated, true);
  assert.equal(dt.getConnectionState().nativeParent, true);

  const helloFrame = server.frames.find((f) => f.method === "hello");
  assert.ok(helloFrame.params.capabilities.includes("domainsV1"));

  // 1. HostScope Query: must omit context and omit commandId.
  const echoRes = await dt.call({
    kind: "query",
    domain: "_ping",
    method: "echo",
    scope: { kind: "host" },
    params: { message: "hi" },
  });
  assert.deepEqual(echoRes, { message: "hi", hostGeneration: "gen-1" });
  const echoFrame = server.frames.find((f) => f.method === "domain._ping.echo");
  assert.equal("context" in echoFrame, false);
  assert.equal("commandId" in echoFrame, false);

  // 2. ProjectScope Mutation via mutate(): includes top-level commandId and project context.
  const cmd1 = "11111111-2222-4333-8444-555555555501";
  const setRes = await dt.mutate({
    domain: "_ping",
    method: "set",
    scope: { kind: "project", projectId: "proj-a" },
    commandId: cmd1,
    params: { key: "greeting", value: "hello" },
  });
  assert.deepEqual(setRes, { key: "greeting", value: "hello", revision: 1 });
  const setFrame = server.frames.find((f) => f.method === "domain._ping.set");
  assert.equal(setFrame.commandId, cmd1);
  assert.deepEqual(setFrame.context, {
    projectId: "proj-a",
    serviceGeneration: "svc-a-1",
    gatewayGeneration: "gen-1",
    grantRevision: 0,
  });

  // 3. Same-commandId CONFLICT settles deterministically with submissionUnknown=false & noMutation=true.
  const conflictId = "11111111-2222-4333-8444-555555555502";
  await assert.rejects(
    dt.call({
      kind: "mutation",
      domain: "_ping",
      method: "set",
      scope: { kind: "project", projectId: "proj-a" },
      commandId: conflictId,
      params: { key: "greeting", value: "tampered", simulatePayloadConflict: true },
    }),
    { commandId: conflictId, submissionUnknown: false, noMutation: true },
  );

  // 4. Watch subscription: early delta arriving before baseline RPC resolves is delivered AFTER baseline;
  // duplicate seq is ignored; replaceable jump coalesces; non-replaceable seq gap invalidates & unsubscribes.
  const observed = [];
  let invalidated = null;
  const sub = await dt.subscribe({
    domain: "_ping",
    method: "watch",
    scope: { kind: "project", projectId: "proj-a" },
    params: { key: "greeting", pushEarlyDeltaBeforeBaselineReturn: true },
    onBaseline: (snap) => observed.push(`baseline:${snap.value}@${snap.revision}`),
    onDelta: (delta, ev) => observed.push(`delta:${delta.value}@${ev.seq}`),
    onInvalidate: (ev) => {
      invalidated = ev;
    },
  });
  assert.deepEqual(observed, ["baseline:baseline@1", "delta:early-delta@2"]);

  // Duplicate seq 2 is ignored.
  server.push({
    version: 1,
    method: "domain.event",
    params: {
      event: "domain.event",
      subscriptionId: sub.subscriptionId,
      domain: "_ping",
      method: "watch",
      hostGeneration: "gen-1",
      serviceGeneration: "svc-a-1",
      seq: 2,
      replaceable: false,
      payload: { key: "greeting", value: "dup", revision: 2 },
    },
  });
  // Coalesced replaceable state jump seq 2 -> 6 succeeds.
  server.push({
    version: 1,
    method: "domain.event",
    params: {
      event: "domain.event",
      subscriptionId: sub.subscriptionId,
      domain: "_ping",
      method: "watch",
      hostGeneration: "gen-1",
      serviceGeneration: "svc-a-1",
      seq: 6,
      replaceable: true,
      payload: { key: "greeting", value: "coalesced", revision: 6 },
    },
  });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(observed, [
    "baseline:baseline@1",
    "delta:early-delta@2",
    "delta:coalesced@6",
  ]);

  // Non-replaceable gap seq 6 -> 8 immediately invalidates with SEQ_GAP and sends domain.unsubscribe without context/commandId.
  server.push({
    version: 1,
    method: "domain.event",
    params: {
      event: "domain.event",
      subscriptionId: sub.subscriptionId,
      domain: "_ping",
      method: "watch",
      hostGeneration: "gen-1",
      serviceGeneration: "svc-a-1",
      seq: 8,
      replaceable: false,
      payload: { key: "greeting", value: "gapped", revision: 8 },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(invalidated?.reason, "SEQ_GAP");
  assert.equal(sub.isDisposed(), true);
  assert.equal(dt.activeSubscriptionCount(), 0);
  const unsubFrame = server.frames.find((f) => f.method === "domain.unsubscribe");
  assert.deepEqual(unsubFrame.params, { subscriptionId: sub.subscriptionId });
  assert.equal("context" in unsubFrame, false);
  assert.equal("commandId" in unsubFrame, false);

  // 5. watch() + explicit unsubscribe(id) disposes cleanly and scoped transport isolates ownership.
  const sub2 = await dt.watch({
    domain: "_ping",
    method: "watch",
    scope: { kind: "project", projectId: "proj-a" },
    params: { key: "watch-alias" },
    onDelta: () => {},
  });
  assert.equal(dt.activeSubscriptionCount(), 1);
  const foreignGuard = new WindowFocusGuard("main", {
    keyWindowId: () => "main",
    isAppActive: () => true,
  });
  const foreignSlot = createScopedSlotContext({
    featureId: "other",
    slotKind: "RightPaneTab",
    slotId: "other-tab",
    projectId: "proj-a",
    navigationEpoch: 1,
    serviceGeneration: "svc-a-1",
    focusGuard: foreignGuard,
    getCurrentProjectId: () => "proj-a",
    getCurrentNavigationEpoch: () => 1,
    getCurrentServiceGeneration: () => "svc-a-1",
    baseTransport: dt,
  });
  await foreignSlot.context.transport.unsubscribe(sub2.subscriptionId);
  assert.equal(sub2.isDisposed(), false, "foreign slot cannot unsubscribe another slot watch");
  await dt.unsubscribe(sub2.subscriptionId);
  assert.equal(sub2.isDisposed(), true);
  assert.equal(dt.activeSubscriptionCount(), 0);
  foreignSlot.dispose();
});

test("B5 native-parent dev loop: clears inherited AREAL_NSH_TICKET_FILE, passes 4 AREAL_*_HOME dirs, verifies Host ID, disposes across two rapid HMR edits, and renews single-use native tickets on forced reconnect", async (t) => {
  // 1. Environment & CLI flags (`B5`).
  const inheritedEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/example",
    CARGO_HOME: "/Users/example/.cargo",
    AREAL_NSH_TICKET_FILE: "/tmp/stale-inherited-ticket-must-be-cleared",
  };
  const parsedDefault = parseIsolatedDevArgs(["--smoke-seconds=5"], {});
  assert.equal(parsedDefault.webTicketFixture, false);
  assert.equal(parsedDefault.smokeSeconds, 5);

  const defaultDev = createIsolatedDevEnv({
    root: "/private/tmp/areal-nsh-live-test",
    baseEnv: inheritedEnv,
    webTicketFixture: false,
    expectedHostId: "host-iso-99",
  });
  assert.equal("AREAL_NSH_TICKET_FILE" in defaultDev.hostEnv, false);
  assert.equal("AREAL_NSH_TICKET_FILE" in defaultDev.nshEnv, false);
  assert.equal(defaultDev.nshEnv.AREAL_EXPECTED_HOST_ID, "host-iso-99");
  assert.equal(defaultDev.nshEnv.HOME, "/Users/example");
  assert.equal(defaultDev.nshEnv.CARGO_HOME, "/Users/example/.cargo");
  for (const key of ISOLATED_HOME_ENV_KEYS) {
    assert.ok(defaultDev.hostEnv[key].startsWith("/private/tmp/areal-nsh-live-test"));
    assert.equal(defaultDev.nshEnv[key], defaultDev.hostEnv[key], `shared isolated ${key}`);
  }

  // Explicit --web-ticket-fixture opts back into ticket file for restricted-scope tests.
  const webFixtureArgs = parseIsolatedDevArgs(["--web-ticket-fixture"], {});
  assert.equal(webFixtureArgs.webTicketFixture, true);
  const webFixtureEnv = createIsolatedDevEnv({
    root: "/private/tmp/areal-nsh-live-test",
    baseEnv: inheritedEnv,
    webTicketFixture: true,
    expectedHostId: "host-iso-99",
  });
  assert.equal(
    webFixtureEnv.nshEnv.AREAL_NSH_TICKET_FILE,
    "/private/tmp/areal-nsh-live-test/ticket",
  );

  // Host identity verification rejects PID / hostId / generation mismatch.
  assert.deepEqual(
    verifyIsolatedHostIdentity({
      bindingIdentity: { hostId: "host-iso-99", generation: "gen-1", pid: 4242 },
      statusTarget: { hostId: "host-iso-99", generation: "gen-1", pid: 4242 },
      expectedPid: 4242,
    }),
    { hostId: "host-iso-99", generation: "gen-1" },
  );
  assert.throws(
    () =>
      verifyIsolatedHostIdentity({
        bindingIdentity: { hostId: "host-iso-99", generation: "gen-1", pid: 4242 },
        statusTarget: { hostId: "foreign-main-host", generation: "gen-1", pid: 4242 },
        expectedPid: 4242,
      }),
    /Isolated Host ID mismatch/,
  );

  // Foreign Host ID rejected by adapter before opening socket.
  releaseNativeParentCalls = [];
  const foreignServer = createFakeHostServer({ hostId: "wrong-host" });
  const badAdapter = createOrdinaryHostWsAdapter(
    () => foreignServer.mintNativeParentTicket(1),
    foreignServer.openSocket,
    { expectedHostId: "host-iso-99", requireNativeParent: true },
  );
  await assert.rejects(
    badAdapter.subscribeShell(() => {}),
    /Expected isolated Host host-iso-99, got wrong-host/,
  );
  assert.deepEqual(releaseNativeParentCalls, ["native-parent-1"]);
  badAdapter.close();

  // 2. Single shared connectHost adapter: two rapid HMR slot edits + forced reconnect renewing fresh single-use ticket.
  releaseNativeParentCalls = [];
  const server = createFakeHostServer({ hostId: "host-iso-99", generation: "gen-iso-1" });
  let connectHostCalls = 0;
  const host = createOrdinaryHostWsAdapter(
    () => server.mintNativeParentTicket(++connectHostCalls),
    server.openSocket,
    { expectedHostId: "host-iso-99", requireNativeParent: true },
  );
  t.after(() => host.close());
  await host.subscribeShell(() => {});
  assert.equal(connectHostCalls, 1);

  const guard = new WindowFocusGuard("main", {
    keyWindowId: () => "main",
    isAppActive: () => true,
  });
  let hmrGeneration = 1;
  const makeHmrSlot = (gen) =>
    createScopedSlotContext({
      featureId: "notes",
      slotKind: "RightPaneTab",
      slotId: "notes-pane",
      projectId: "proj-a",
      navigationEpoch: gen,
      serviceGeneration: "svc-a-1",
      focusGuard: guard,
      getCurrentProjectId: () => "proj-a",
      getCurrentNavigationEpoch: () => hmrGeneration,
      getCurrentServiceGeneration: () => "svc-a-1",
      baseTransport: host.domainTransport,
    });

  const receivedByEdit = { v1: [], v2: [], v3: [] };
  const slotV1 = makeHmrSlot(1);
  const subV1 = await slotV1.context.transport.subscribe({
    domain: "_ping",
    method: "watch",
    scope: { kind: "project", projectId: "proj-a" },
    params: { key: "hmr" },
    onDelta: (d) => receivedByEdit.v1.push(d.value),
  });

  // Rapid HMR edit #1 -> dispose v1, mount v2
  hmrGeneration = 2;
  slotV1.dispose();
  const slotV2 = makeHmrSlot(2);
  const subV2 = await slotV2.context.transport.subscribe({
    domain: "_ping",
    method: "watch",
    scope: { kind: "project", projectId: "proj-a" },
    params: { key: "hmr" },
    onDelta: (d) => receivedByEdit.v2.push(d.value),
  });

  // Rapid HMR edit #2 -> dispose v2, mount v3
  hmrGeneration = 3;
  slotV2.dispose();
  const slotV3 = makeHmrSlot(3);
  const subV3 = await slotV3.context.transport.subscribe({
    domain: "_ping",
    method: "watch",
    scope: { kind: "project", projectId: "proj-a" },
    params: { key: "hmr" },
    onDelta: (d) => receivedByEdit.v3.push(d.value),
  });

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(host.domainTransport.activeSubscriptionCount(), 1);
  const unsubscribedIds = server.frames
    .filter((f) => f.method === "domain.unsubscribe")
    .map((f) => f.params.subscriptionId);
  assert.deepEqual(unsubscribedIds, [subV1.subscriptionId, subV2.subscriptionId]);

  for (const targetSub of [subV1.subscriptionId, subV2.subscriptionId, subV3.subscriptionId]) {
    server.push({
      version: 1,
      method: "domain.event",
      params: {
        event: "domain.event",
        subscriptionId: targetSub,
        domain: "_ping",
        method: "watch",
        hostGeneration: "gen-iso-1",
        serviceGeneration: "svc-a-1",
        seq: 2,
        replaceable: false,
        payload: { key: "hmr", value: `for-${targetSub}`, revision: 2 },
      },
    });
  }
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(receivedByEdit.v1, []);
  assert.deepEqual(receivedByEdit.v2, []);
  assert.deepEqual(receivedByEdit.v3, [`for-${subV3.subscriptionId}`]);

  // 3. Forced disconnect during in-flight mutation -> releases nativeParent-1, clears stale subscriptions,
  // mints fresh single-use web.ticket via connectHost() (#2) on reconnect, and recovers via domain.receipt!
  const recoverCmdId = "11111111-2222-4333-8444-555555555599";
  await assert.rejects(
    slotV3.context.transport.call({
      kind: "mutation",
      domain: "_ping",
      method: "set",
      scope: { kind: "project", projectId: "proj-a" },
      commandId: recoverCmdId,
      params: { key: "durable", value: "persisted-before-drop", dropBeforeReply: true },
    }),
    { commandId: recoverCmdId, submissionUnknown: true },
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(host.domainTransport.getConnectionState().phase, "disconnected");
  assert.equal(host.domainTransport.activeSubscriptionCount(), 0);
  assert.deepEqual(releaseNativeParentCalls, ["native-parent-1"]);

  // Reconnect automatically renews fresh single-use ticket #2 via connectHost (replaying ticket #1 would fail UNAUTHORIZED!).
  await host.subscribeShell(() => {});
  assert.equal(connectHostCalls, 2);
  assert.equal(server.consumedTickets.size, 2);
  assert.equal(host.domainTransport.getConnectionState().phase, "connected");
  assert.equal(host.domainTransport.getConnectionState().connectionEpoch, 2);

  // Reconcile original commandId over domain.receipt control lane without replaying domain._ping.set!
  const receipt = await slotV3.context.transport.receipt({
    commandId: recoverCmdId,
    scope: { kind: "project", projectId: "proj-a" },
    expectedDomain: "_ping",
    expectedMethod: "set",
    expectedTarget: "durable",
  });
  assert.deepEqual(receipt, {
    commandId: recoverCmdId,
    admissionState: "accepted",
    submissionUnknown: false,
    domain: "_ping",
    method: "set",
    target: "durable",
    result: { key: "durable", value: "persisted-before-drop", revision: 1 },
  });
  assert.equal(
    server.frames.filter((f) => f.method === "domain._ping.set" && f.commandId === recoverCmdId)
      .length,
    1,
    "never auto-replays uncertain domain mutation across reconnect",
  );
  slotV3.dispose();
});

test("parseFeatureRegistryManifest rejects non-data/reserved/duplicate entries and createFeatureI18n translates reactively", () => {
  assert.throws(() => parseFeatureRegistryManifest(null), /plain JSON object/);
  assert.throws(
    () => parseFeatureRegistryManifest({ schemaVersion: 2, features: {} }),
    /schemaVersion/,
  );
  assert.throws(
    () =>
      parseFeatureRegistryManifest({
        schemaVersion: 1,
        features: {
          BadUpper: { slots: {} },
        },
      }),
    /Invalid feature ID/,
  );
  assert.throws(
    () =>
      parseFeatureRegistryManifest({
        schemaVersion: 1,
        features: {
          notes: {
            slots: {
              rightPaneTabs: [{ id: "files", titleKey: "Notes" }],
            },
          },
        },
      }),
    /reserved RightPaneTab id "files"/,
  );
  assert.throws(
    () =>
      parseFeatureRegistryManifest({
        schemaVersion: 1,
        features: {
          notes: {
            extraExecutableField: true,
            slots: {},
          },
        },
      }),
    /Invalid feature registry key "extraExecutableField"/,
  );

  const notesI18n = createFeatureI18n("notes", {
    "zh-CN": {
      "Project Notes": "项目笔记",
      "Note count: {0}": "笔记数量：{0}",
    },
  });
  uiLocale.set("en");
  assert.equal(notesI18n.t("Project Notes"), "Project Notes");
  assert.equal(notesI18n.t("Note count: {0}", 3), "Note count: 3");
  uiLocale.set("zh-CN");
  assert.equal(notesI18n.t("Project Notes"), "项目笔记");
  assert.equal(notesI18n.t("Note count: {0}", 3), "笔记数量：3");
  uiLocale.set("en");

  // Undeclared module handlers not listed in registry.json are never resolved.
  const resolved = resolveDeclarativeSlots({
    manifest: {
      schemaVersion: 1,
      features: {
        notes: {
          enabled: true,
          domains: ["_ping"],
          slots: {
            rightPaneTabs: [{ id: "notes-tab", titleKey: "Project Notes" }],
          },
        },
      },
    },
    modules: {
      notes: {
        i18n: notesI18n.catalog,
        rightPaneTabs: {
          "notes-tab": () => null,
          "sneaky-undeclared-tab": () => null,
        },
        commandActions: {
          "sneaky-undeclared-cmd": () => {},
        },
      },
    },
  });
  assert.equal(resolved.rightPaneTabs.length, 1);
  assert.equal(resolved.rightPaneTabs[0].id, "notes-tab");
  assert.equal(resolved.commandActions.length, 0);
  resolved.disposeI18n();
});

test("LoopbackWsTransport.receipt fails closed when expectedPayloadSha256 is missing or mismatched on wire", async (t) => {
  const server = createFakeHostServer();
  let parentSeq = 0;
  const host = createOrdinaryHostWsAdapter(
    () => server.mintNativeParentTicket(++parentSeq),
    server.openSocket,
    { expectedHostId: "host-isolated-1", requireNativeParent: true },
  );
  t.after(() => host.close());
  await host.subscribeShell(() => {});

  const dt = host.domainTransport;
  const expectedDigest = "a".repeat(64);
  const otherDigest = "b".repeat(64);

  // 1. Matching wire payloadSha256 preserves "accepted" and exposes payloadSha256.
  const matchedCmdId = "11111111-2222-4333-8444-555555555601";
  await dt.mutate({
    domain: "_ping",
    method: "set",
    scope: { kind: "project", projectId: "proj-a" },
    commandId: matchedCmdId,
    params: { key: "k-match", value: "v-match", wirePayloadSha256: expectedDigest },
  });
  const matchedReceipt = await dt.receipt({
    commandId: matchedCmdId,
    scope: { kind: "project", projectId: "proj-a" },
    expectedDomain: "_ping",
    expectedMethod: "set",
    expectedTarget: "k-match",
    expectedPayloadSha256: expectedDigest,
  });
  assert.deepEqual(matchedReceipt, {
    commandId: matchedCmdId,
    admissionState: "accepted",
    submissionUnknown: false,
    domain: "_ping",
    method: "set",
    target: "k-match",
    payloadSha256: expectedDigest,
    result: { key: "k-match", value: "v-match", revision: 1 },
  });

  // 2. Wire response omitting payloadSha256 downgrades "accepted" to honest "unknown" and strips result.
  const omittedCmdId = "11111111-2222-4333-8444-555555555602";
  await dt.mutate({
    domain: "_ping",
    method: "set",
    scope: { kind: "project", projectId: "proj-a" },
    commandId: omittedCmdId,
    params: { key: "k-omit", value: "v-omit" },
  });
  const omittedReceipt = await dt.receipt({
    commandId: omittedCmdId,
    scope: { kind: "project", projectId: "proj-a" },
    expectedDomain: "_ping",
    expectedMethod: "set",
    expectedTarget: "k-omit",
    expectedPayloadSha256: expectedDigest,
  });
  assert.equal(omittedReceipt.admissionState, "unknown");
  assert.equal(omittedReceipt.submissionUnknown, true);
  assert.equal("result" in omittedReceipt, false);
  assert.equal(omittedReceipt.payloadSha256, undefined);

  // 3. Wire response with different payloadSha256 downgrades "accepted" to honest "unknown" and strips result.
  const mismatchCmdId = "11111111-2222-4333-8444-555555555603";
  await dt.mutate({
    domain: "_ping",
    method: "set",
    scope: { kind: "project", projectId: "proj-a" },
    commandId: mismatchCmdId,
    params: { key: "k-mismatch", value: "v-mismatch", wirePayloadSha256: otherDigest },
  });
  const mismatchReceipt = await dt.receipt({
    commandId: mismatchCmdId,
    scope: { kind: "project", projectId: "proj-a" },
    expectedDomain: "_ping",
    expectedMethod: "set",
    expectedTarget: "k-mismatch",
    expectedPayloadSha256: expectedDigest,
  });
  assert.equal(mismatchReceipt.admissionState, "unknown");
  assert.equal(mismatchReceipt.submissionUnknown, true);
  assert.equal("result" in mismatchReceipt, false);
  assert.equal(mismatchReceipt.payloadSha256, otherDigest);

  // Closed domain.receipt wire envelope must never inject expectedPayloadSha256 into params.
  const receiptFrames = server.frames.filter((f) => f.method === "domain.receipt");
  assert.equal(receiptFrames.length, 3);
  for (const frame of receiptFrames) {
    assert.deepEqual(Object.keys(frame.params), ["commandId"]);
  }
});

test("LoopbackWsTransport.receipt snapshots expectedPayloadSha256 before await and rejects explicit empty digest", async (t) => {
  const server = createFakeHostServer();
  let parentSeq = 0;
  const host = createOrdinaryHostWsAdapter(
    () => server.mintNativeParentTicket(++parentSeq),
    server.openSocket,
    { expectedHostId: "host-isolated-1", requireNativeParent: true },
  );
  t.after(() => host.close());
  await host.subscribeShell(() => {});

  const dt = host.domainTransport;
  const expectedDigest = "c".repeat(64);
  const cmdId = "11111111-2222-4333-8444-555555555604";

  await dt.mutate({
    domain: "_ping",
    method: "set",
    scope: { kind: "project", projectId: "proj-a" },
    commandId: cmdId,
    params: { key: "k-inflight", value: "v-inflight" },
  });

  // 1. Mutating q.expectedPayloadSha256 = "" while receipt() is in flight must not bypass digest verification.
  const q = {
    commandId: cmdId,
    scope: { kind: "project", projectId: "proj-a" },
    expectedDomain: "_ping",
    expectedMethod: "set",
    expectedTarget: "k-inflight",
    expectedPayloadSha256: expectedDigest,
  };
  const pendingEmptyMutation = dt.receipt(q);
  q.expectedPayloadSha256 = "";
  const mutatedToEmpty = await pendingEmptyMutation;
  assert.equal(mutatedToEmpty.admissionState, "unknown");
  assert.equal(mutatedToEmpty.submissionUnknown, true);
  assert.equal(mutatedToEmpty.result, undefined);
  assert.equal("result" in mutatedToEmpty, false);

  // 2. Mutating q.expectedPayloadSha256 = undefined while receipt() is in flight also honors pre-await snapshot.
  const q2 = {
    commandId: cmdId,
    scope: { kind: "project", projectId: "proj-a" },
    expectedDomain: "_ping",
    expectedMethod: "set",
    expectedTarget: "k-inflight",
    expectedPayloadSha256: expectedDigest,
  };
  const pendingUndefinedMutation = dt.receipt(q2);
  q2.expectedPayloadSha256 = undefined;
  const mutatedToUndefined = await pendingUndefinedMutation;
  assert.equal(mutatedToUndefined.admissionState, "unknown");
  assert.equal(mutatedToUndefined.submissionUnknown, true);
  assert.equal(mutatedToUndefined.result, undefined);
  assert.equal("result" in mutatedToUndefined, false);

  // 3. Explicitly passing expectedPayloadSha256: "" fails closed instead of dropping the digest guard.
  const explicitEmpty = await dt.receipt({
    commandId: cmdId,
    scope: { kind: "project", projectId: "proj-a" },
    expectedDomain: "_ping",
    expectedMethod: "set",
    expectedTarget: "k-inflight",
    expectedPayloadSha256: "",
  });
  assert.equal(explicitEmpty.admissionState, "unknown");
  assert.equal(explicitEmpty.submissionUnknown, true);
  assert.equal(explicitEmpty.result, undefined);
  assert.equal("result" in explicitEmpty, false);
});

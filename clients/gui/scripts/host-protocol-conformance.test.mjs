import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, mkdir, readdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { on, once } from "node:events";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { nativeHostFixture, nativeCoreProject } from "./remote-native-host-fixture.mjs";
import { relayFixture } from "./remote-relay-fixture.mjs";
import { runWithIsolatedCA, until } from "./remote-native-push-fixture.mjs";
import { createIdentity, identityId, secureChannel } from "../packages/remote/src/channel.mjs";
import { createRemoteWire } from "../packages/remote/src/wire.mjs";
import * as CM from "./host-protocol-conformance-manifest.mts";

const require = createRequire(new URL("../app/package.json", import.meta.url));
const Ajv2020 = createRequire(import.meta.url)("ajv/dist/2020.js").default;
const WebSocket = require("ws");
const schema = JSON.parse(
  await readFile(new URL("../../../schemas/areal-host-protocol-v1.json", import.meta.url), "utf8"),
);
const ajv = new Ajv2020({ strict: false, allErrors: true });
const hyphenatedUuid = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
const uuid = new RegExp(
  `^(?:[0-9a-fA-F]{32}|${hyphenatedUuid}|urn:uuid:${hyphenatedUuid}|\\{${hyphenatedUuid}\\})$`,
);
ajv.addFormat("uuid", {
  type: "string",
  validate: (value) => uuid.exec(value)?.[0] === value,
});
ajv.addKeyword({
  keyword: "x-maxUtf8Bytes",
  type: "string",
  schemaType: "number",
  validate: (limit, value) => Buffer.byteLength(value, "utf8") <= limit,
});
const { addHostProtocolSchemas } = createRequire(import.meta.url)(
  "./host-protocol-schema-registry.cjs",
);
addHostProtocolSchemas(
  ajv,
  schema,
  JSON.parse(
    await readFile(new URL("../../../schemas/areal-core-v1.json", import.meta.url), "utf8"),
  ),
);
const validators = new Map();
function conforms(ref, value, expected = true) {
  if (!validators.has(ref)) validators.set(ref, ajv.compile({ $ref: `${schema.$id}${ref}` }));
  const validate = validators.get(ref);
  assert.equal(validate(value), expected, `${ref}: ${ajv.errorsText(validate.errors)}`);
}
function methodRef(transport, method, kind) {
  const ref = schema["x-current"][transport].methods[method]?.[kind];
  assert.equal(typeof ref, "string", `current ${transport} ${method} ${kind} is declared`);
  return ref;
}
async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Host protocol conformance reply deadline")),
          15000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function localConnection(t, fixture, offers = []) {
  const descriptor = JSON.parse(
    await readFile(join(fixture.home, "host/auth-binding.json"), "utf8"),
  ).identity;
  const authToken = JSON.parse(await readFile(descriptor.authFile, "utf8"));
  const socket = connect(descriptor.socketPath);
  const failed = new Promise((_, reject) => socket.once("error", reject));
  t.after(() => socket.destroy());
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const next = async () => {
    const line = await deadline(Promise.race([lines.next(), failed]));
    return line.done ? undefined : JSON.parse(line.value);
  };
  const send = (request) => socket.write(`${JSON.stringify(request)}\n`);
  const request = async (method, params = {}, expectOk = true) => {
    const value = { version: 1, id: randomUUID(), method, params };
    conforms(methodRef("local", method, "request"), value);
    send(value);
    for (;;) {
      const response = await next();
      if (typeof response?.method === "string") {
        const ref = schema["x-current"].local.events[response.method]?.schema;
        assert.equal(typeof ref, "string", `actual local event ${response.method} is declared`);
        conforms(ref, response);
        continue;
      }
      conforms("#/$defs/LocalResponse", response);
      if (response.id !== value.id) continue;
      if (!expectOk) return response;
      assert.equal(response.error, undefined);
      conforms(methodRef("local", method, "result"), response.result);
      return response.result;
    }
  };
  const { ownerNonce, capabilities } = await request("hello", {
    protocolVersions: [1],
    capabilities: ["nativeDesktopV2", ...offers],
    authToken,
  });
  return { request, send, next, ownerNonce, capabilities };
}
async function loopbackConnection(t, local, expectedGeneration, origin, capabilities, binding) {
  const ticket = await local.request("web.ticket", {
    ownerNonce: local.ownerNonce,
    origin,
    ...binding,
    expectedGeneration,
  });
  return openLoopback(t, ticket, expectedGeneration, capabilities);
}
async function openLoopback(t, ticket, expectedGeneration, capabilities) {
  const ws = new WebSocket(ticket.websocketUrl, { origin: ticket.pageOrigin ?? ticket.origin });
  t.after(() => ws.terminate());
  const messages = on(ws, "message");
  await once(ws, "open");
  const exchange = async (request) => {
    ws.send(JSON.stringify(request));
    for (;;) {
      const { value } = await deadline(messages.next());
      const response = JSON.parse(value[0].toString());
      if (response.id !== request.id) continue;
      conforms("#/$defs/LoopbackResponse", response);
      return response;
    }
  };
  const rpc = async (method, params) => {
    const request = { version: 1, id: randomUUID(), method, params };
    conforms(methodRef("loopback", method, "request"), request);
    const response = await exchange(request);
    assert.equal(response.error, undefined);
    conforms(methodRef("loopback", method, "result"), response.result);
    return response.result;
  };
  const negotiated = await rpc("hello", {
    protocolVersions: [1],
    capabilities,
    ticket: ticket.scopedWsTicket ?? ticket.ticket,
    expectedGeneration: ticket.generation,
  });
  if (ticket.scopedWsTicket) {
    assert.deepEqual(negotiated.capabilities, ["surface-v2"]);
    assert.deepEqual(negotiated.negotiatedCapabilities, ["gui-read-v1", "gui-write-v1"]);
  } else {
    const offers = capabilities.includes("gui-write-v1")
      ? capabilities
      : capabilities.filter((c) => c !== "sideCreateWatchV1" && c !== "deferredSendV1");
    assert.deepEqual(
      negotiated.negotiatedCapabilities,
      offers.filter((c) => c !== "swarmV1"),
    );
  }
  assert.equal(negotiated.generation, expectedGeneration);
  return { rpc, exchange, messages, negotiated, ws };
}
async function remoteConnection(t, fixture, relay, projectId, capabilities) {
  const invite = new URLSearchParams(
    new URL(
      (await fixture.remote.control({ operation: "pair", transport: "relay" })).payload,
    ).hash.slice(1),
  ).get("invite");
  const identity = await createIdentity();
  const socket = new WebSocket(relay.origin.replace(/^https:/, "wss:") + "/remote/socket", {
    origin: relay.origin,
  });
  const failed = new Promise((_, reject) => socket.once("error", reject));
  const wait = (promise) => deadline(Promise.race([promise, failed]));
  t.after(() => socket.terminate());
  const { wire, ready } = createRemoteWire(socket, { room: fixture.remote.config.room });
  await wait(ready);
  const secure = await wait(
    secureChannel(wire, identity, identityId(fixture.remote.config.identity)),
  );
  const messages = secure.messages();
  const next = async () => {
    const item = await wait(messages.next());
    assert.equal(item.done, false, "actual Noise connection remains open");
    return item.value;
  };
  const hello = {
    method: "hello",
    apiVersion: "areal.remote.v2",
    clientVersion: "a0-conformance",
    displayName: "A0 conformance",
    clientKind: "ios",
    inviteSecret: invite,
    ...(capabilities ? { capabilities } : {}),
  };
  conforms(schema["x-current"].remote.hello, hello);
  secure.send(hello);
  const pairing = await next();
  assert.equal(pairing.event, "pairing");
  conforms("#/$defs/RemotePairing", pairing);
  await fixture.remote.control({
    operation: "approve",
    id: identityId(identity),
    projects: [projectId],
    preset: "Operator",
  });
  const active = await next();
  conforms(schema["x-current"].remote.ready, active);
  assert.equal(active.event, "ready");
  assert.deepEqual(
    [...active.methods].sort(),
    Object.entries(schema["x-current"].remote.methods)
      // project.models.page 仅在协商 modelsCatalogV1 后列入 readMethods，不属于基础 methods。
      .filter(([method, entry]) => !entry.capability && method !== "project.models.page")
      .map(([method]) => method)
      .sort(),
  );
  return {
    active,
    async rpc(request, valid = true) {
      const value = { id: randomUUID(), ...request };
      conforms(methodRef("remote", value.method, "request"), value, valid);
      secure.send(value);
      for (;;) {
        const response = await next();
        if (response.id !== value.id) {
          const ref = schema["x-current"].remote.events[response.event];
          assert.equal(typeof ref, "string", `actual Remote event ${response.event} is declared`);
          conforms(ref, response);
          continue;
        }
        if (response.error) conforms("#/$defs/RemoteError", response.error);
        else conforms(methodRef("remote", value.method, "result"), response.result);
        conforms("#/$defs/RemoteResponse", response);
        return response;
      }
    },
  };
}

const swarmMethods = Object.keys(schema["x-current"].remote.methods).filter((m) =>
  m.startsWith("swarm."),
);
const example = (ref) => schema.$defs[ref.slice(8)].examples[0];

test("Swarm enforces byte limits and explicit fork and Ask semantics on both entry points", () => {
  const open = { logicalProjectId: "p", parentThreadId: "t" };
  const post = { swarmId: "s", text: "ask" };
  const ask = { kind: "clarification", targetMemberId: "reviewer" };
  for (const [ref, limit, make] of [
    ["SwarmOpenParams", 8192, (brief) => ({ ...open, brief })],
    ["SwarmOpenParams", 32768, (plan) => ({ ...open, plan })],
    ["SwarmBoardPostParams", 64, (topic) => ({ ...post, topic })],
    ["SwarmBoardPostParams", 8192, (text) => ({ ...post, text })],
    ["SwarmBoardPostParams", 280, (summary) => ({ ...post, ask: { ...ask, summary } })],
  ]) {
    const full = "界".repeat(Math.floor(limit / 3)) + "x".repeat(limit % 3);
    conforms("#/$defs/" + ref, make(full));
    conforms("#/$defs/" + ref, make(full + "x"), false);
  }
  const overhead = Buffer.byteLength(JSON.stringify([{ fileRef: "" }]));
  const fileRef = "x".repeat(4096 - overhead);
  conforms("#/$defs/SwarmAttachments", [{ fileRef }]);
  conforms("#/$defs/SwarmAttachments", [{ fileRef }, { fileRef: "f" }], false);
  for (const ref of [
    "/etc/passwd",
    "~/secret",
    "../file",
    "src/../file",
    "file://test",
    "dir/.env",
  ]) {
    conforms("#/$defs/SwarmAttachments", [{ fileRef: ref }], false);
  }
  const spawn = example("#/$defs/SwarmMemberSpawnParams");
  const { forkAnchorTurnId: _, ...unanchored } = spawn;
  for (const [params, ok] of [
    [spawn, true],
    [unanchored, false],
    [{ ...spawn, workspaceMode: "worktree" }, false],
    [{ ...spawn, contextMode: "fresh" }, false],
    [{ ...unanchored, contextMode: "fresh", workspaceMode: "worktree" }, true],
  ]) {
    conforms("#/$defs/SwarmMemberSpawnParams", params, ok);
    const { swarmId: _swarmId, ...args } = params;
    conforms(
      "#/$defs/SwarmToolsV1",
      { name: "swarm_manage", arguments: { action: "spawn", ...args } },
      ok,
    );
  }
  for (const [args, ok] of [
    [{}, false],
    [{ text: " " }, false],
    [{ resolveAskId: "a" }, true],
    [{ text: "ok" }, true],
    [{ text: "ok", ask: { kind: "human_decision", summary: "Approve?" } }, false],
  ]) {
    conforms("#/$defs/SwarmBoardPostParams", { swarmId: "s", ...args }, ok);
    conforms("#/$defs/SwarmToolsV1", { name: "board_post", arguments: args }, ok);
  }
  const send = { swarmId: "s", memberId: "m", text: "OK" };
  conforms("#/$defs/SwarmMemberSendParams", send);
  conforms("#/$defs/SwarmMemberSendParams", { ...send, resolveAskId: "a" });
  conforms("#/$defs/SwarmMemberSendParams", { ...send, resolveAll: true }, false);
  const setModel = { swarmId: "s", memberId: "m", action: "setModel" };
  conforms("#/$defs/SwarmMemberControlParams", setModel, false);
  conforms("#/$defs/SwarmMemberControlParams", {
    ...setModel,
    model: { providerId: "p", modelId: "m" },
  });
  for (const tool of schema.$defs.SwarmToolsV1.examples) conforms("#/$defs/SwarmToolsV1", tool);
});

test("Swarm file references and diff paths allow source and reject credential names", () => {
  for (const [path, allowed] of [
    ["core/host/src/workbench_owner/credentials.rs", true],
    ["src/credentials.ts", true],
    ["dir/.ENV", false],
    ["dir/.Env.production", false],
    ["Credentials.json", false],
    ["config/CREDENTIALS.YmL", false],
    ["credentials", false],
    ["ID_RSA", false],
    ["ssh/Id_Ed25519.pem", false],
    ["src/../file", false],
  ]) {
    conforms("#/$defs/SwarmAttachments", [{ fileRef: path }], allowed);
    conforms("#/$defs/SwarmMemberDiffParams", { swarmId: "s", memberId: "m", path }, allowed);
  }
});

test("Swarm board events add and remove asks without replacing the snapshot", () => {
  const event = example("#/$defs/SwarmBoardPosted");
  const delta = {
    added: [
      {
        source: "board_ask",
        askId: "next",
        kind: "clarification",
        targetMemberId: "reviewer",
        summary: "Which file?",
      },
    ],
    removedAskIds: ["previous"],
  };
  const frame = { ...event, openAsksDelta: delta };
  conforms("#/$defs/SwarmBoardPosted", JSON.parse(JSON.stringify(frame)));
  assert.deepEqual(event.openAsksDelta, delta);
  conforms("#/$defs/SwarmBoardPosted", {
    ...event,
    openAsksDelta: { removedInteractionIds: ["i"] },
  });
  for (const invalid of [
    delta.added,
    { ...delta, extra: true },
    { removedAskIds: [""] },
    { removedInteractionIds: [42] },
  ]) {
    conforms("#/$defs/SwarmBoardPosted", { ...event, openAsksDelta: invalid }, false);
  }
});

test("Swarm ordinary and resync notifications keep all five identity fields", () => {
  for (const event of ["swarm.updated", "swarm.board.posted", "swarm.member.stateChanged"]) {
    const ref = schema["x-current"].loopback.events[event];
    const frames = schema.$defs[ref.slice(8)].examples;
    assert.equal(frames.length, 2);
    assert.equal(frames[1].params.resyncRequired, true);
    for (const frame of frames) {
      assert.equal(frame.params.event, frame.method);
      conforms("#/$defs/LocalNotification", frame);
      conforms("#/$defs/LoopbackNotification", frame);
      conforms("#/$defs/RemoteNotification", frame.params);
      const other = event === "swarm.updated" ? "swarm.board.posted" : "swarm.updated";
      conforms("#/$defs/LoopbackNotification", { ...frame, method: other }, false);
      if (frame.params.resyncRequired) {
        conforms(ref, { ...frame, params: { ...frame.params, resyncRequired: false } }, false);
      }
      for (const key of ["event", "subscriptionId", "hostGeneration", "swarmId", "eventSeq"]) {
        const bad = structuredClone(frame);
        delete bad.params[key];
        conforms(ref, bad, false);
      }
    }
  }
});

test("deferred receipts separate Host preparation from Core admission", () => {
  const stored = schema.$defs.RemoteDeferredReceipt.examples[0];
  const accepted = { ...stored, preparationPhase: "accepted" };
  for (const receipt of [stored, { ...accepted, turnId: "t" }, { ...accepted, queueItemId: "q" }]) {
    conforms(methodRef("remote", "session.sendDeferred", "result"), receipt);
    conforms(methodRef("remote", "command.read", "result"), receipt);
    conforms("#/$defs/RemoteNotification", { event: "command.updated", receipt });
    conforms(methodRef("remote", "session.send", "result"), receipt, false);
  }
  for (const bad of [
    accepted,
    { ...accepted, turnId: "t", queueItemId: "q" },
    { ...stored, turnId: "t" },
    { ...stored, admissionState: "pending" },
    { ...stored, preparationPhase: "queued" },
  ]) {
    conforms(methodRef("remote", "command.read", "result"), bad, false);
  }
  const cancelling = { ...stored, preparationPhase: "dispatching", cancelRequested: true };
  conforms("#/$defs/RemoteCommandReadResult", cancelling);
  const cancel = methodRef("remote", "command.cancel", "result");
  const { commandId, receiptSequence } = stored;
  for (const outcome of ["cancelled", "cancelRequested", "accepted", "rejected", "unknown"]) {
    conforms(cancel, { commandId, receiptSequence, outcome });
  }
  conforms(cancel, { commandId, receiptSequence, outcome: "dispatching" }, false);
});

test("deferred rejection explains failure and acceptance preserves cancellation intent", () => {
  const stored = schema.$defs.RemoteDeferredReceipt.examples[0];
  const error = { code: "TARGET_CHANGED", message: "Worktree changed" };
  const rejected = { ...stored, preparationPhase: "rejected" };
  const accepted = { ...stored, preparationPhase: "accepted", cancelRequested: true };
  const check = (receipt, valid) => {
    conforms(methodRef("remote", "session.sendDeferred", "result"), receipt, valid);
    conforms(methodRef("remote", "command.read", "result"), receipt, valid);
    conforms("#/$defs/RemoteNotification", { event: "command.updated", receipt }, valid);
  };
  check({ ...rejected, error }, true);
  check(rejected, false);
  check({ ...rejected, error: { code: error.code } }, false);
  for (const preparationPhase of ["stored", "preparing", "dispatching", "cancelled", "unknown"]) {
    check({ ...stored, preparationPhase, error }, false);
  }
  for (const target of [{ turnId: "t" }, { queueItemId: "q" }]) {
    check({ ...accepted, ...target }, true);
    check({ ...accepted, ...target, error }, false);
    check({ ...accepted, ...target, cancelRequested: "true" }, false);
  }
});

test("deferred sends freeze configuration and structured uploaded attachments", () => {
  const input = schema.$defs.RemoteSessionSendDeferredRequest.examples[0].params;
  const ref = "#/$defs/RemoteSessionSendDeferredParams";
  conforms(ref, {
    executionProjectId: "checkout",
    threadId: "thread",
    draftRevision: 2,
    text: "hello",
    model: { providerId: "provider", modelId: "model" },
    parameters: { reasoningEffort: "high" },
    options: { permissionPreset: "ask" },
  });
  conforms(ref, { ...input, options: { permissionPreset: "other" } }, false);
  conforms(ref, { ...input, draftRevision: -1 }, false);
  const file = { type: "file", url: "areal://blob/ready_1", name: "a.txt", mimeType: "text/plain" };
  const attachments = [
    file,
    { type: "image", url: "areal://blob/i" },
    { type: "audio", url: "areal://blob/a" },
  ];
  conforms(ref, { ...input, attachments });
  for (const invalid of [
    file.url,
    { url: file.url },
    { type: "file" },
    { ...file, type: "video" },
    { ...file, url: "file:///mutable" },
    { ...file, url: "areal://blob/" + "x".repeat(244) },
    { ...file, name: "x".repeat(256) },
    { ...file, mimeType: "x".repeat(129) },
    { ...file, path: "/local" },
  ]) {
    conforms(ref, { ...input, attachments: [invalid] }, false);
  }
  conforms(ref, { ...input, attachments: Array(17).fill(file) }, false);
});

test("idle queue steering declares its capability and preserves a typed receipt", () => {
  for (const method of ["project.models", "project.models.page"]) {
    const ref = methodRef("remote", method, "result") + "/properties/features";
    const features = Object.fromEntries(
      schema.$defs[ref.split("/")[2]].properties.features.required.map((key) => [key, false]),
    );
    conforms(ref, { ...features, idleQueueSteer: true });
    conforms(ref, { ...features, idleQueueSteer: "true" }, false);
  }
  conforms("#/$defs/RemoteSessionControlParams", {
    threadId: "thread",
    operation: "queueSteer",
    expectedRevision: 3,
    values: { queueItemId: "selected", expectedTurnId: "idle" },
  });
  const result = {
    commandId: randomUUID(),
    method: "session.control",
    admissionState: "accepted",
    submissionUnknown: false,
    turnId: "started",
    receipt: { queueItemId: "selected", queueRevision: 4 },
  };
  for (const method of ["session.control", "command.read"]) {
    const ref = methodRef("remote", method, "result");
    conforms(ref, result);
    conforms(ref, { ...result, receipt: { ...result.receipt, queueRevision: -1 } }, false);
  }
});

test("native settings accept notification preferences on subscribe and push", () => {
  const settings = {
    httpProxy: "",
    httpProxyNoProxy: "",
    httpProxyCaCertPath: "",
    taskNotifications: false,
    permissionNotifications: false,
    questionNotifications: false,
    turnNotifications: "never",
    notificationSound: "silent",
  };
  const snapshot = { ...schema.$defs.NativeShellSnapshot.examples[0], networkSettings: settings };
  conforms("#/$defs/NativeShellSnapshot", snapshot);
  const push = (value) => ({
    version: 1,
    method: "host.shellSettings.changed",
    params: { ...snapshot, networkSettings: value },
  });
  const ref = schema["x-current"].local.events["host.shellSettings.changed"].schema;
  conforms(ref, push(settings));
  conforms(ref, push({ ...settings, turnNotifications: true }), false);
  conforms(ref, push({ ...settings, notificationSound: "always" }), false);
  conforms(ref, push({ ...settings, questionNotifications: "false" }), false);
});

test("local native notice has a bounded logical target and body", () => {
  const ref = schema["x-current"].local.events["host.notice"].schema;
  const notice = {
    id: "original",
    projectId: "logical-project",
    kind: "completion",
    body: "Completed",
    threadId: "thread",
  };
  const envelope = (value) => ({
    version: 1,
    method: "host.notice",
    params: { generation: randomUUID(), notice: value },
  });
  conforms(ref, envelope(notice));
  conforms(ref, envelope({ ...notice, body: "x".repeat(201) }), false);
  conforms(ref, envelope({ ...notice, requestBody: "private" }), false);
});

test("workspace resolution and degraded configuration follow the native wire contract", () => {
  const params = { expectedGeneration: randomUUID(), projectId: "project", canonical: true };
  conforms("#/$defs/NativeWorkspaceResolveParams", params);
  conforms("#/$defs/NativeWorkspaceResolveParams", { ...params, canonical: "true" }, false);
  conforms("#/$defs/NativeWorkspaceResolveParams", { ...params, extra: true }, false);
  conforms("#/$defs/NativeResolvedWorkspace", {
    projectId: "project",
    executionProjectId: "project",
    generation: params.expectedGeneration,
    root: "/checkout",
    projectName: "Custom",
    hidden: true,
  });
  conforms("#/$defs/NativeSessionNames", { names: [], configurationError: true });
});

if (!process.env.RC12_TLS_HOME) {
  test("Host protocol conformance uses isolated Relay TLS roots", async () => {
    await runWithIsolatedCA(import.meta.filename);
  });
} else {
  const executedMethods = new Map();
  const c = (sc, spec) => CM.creditMethod(executedMethods, sc, spec);
  const localWrite = async (local, method, params) => {
    const commandId = randomUUID();
    const res = await local.request(method, { ...params, commandId });
    conforms("#/$defs/NativeMutationReceipt", res);
    return CM.assertNativeMutationReceipt(res, commandId, method);
  };
  async function checkSwarmGate(transport, send) {
    assert.equal(swarmMethods.length, 12);
    for (const method of swarmMethods) {
      const entry = schema["x-current"][transport].methods[method];
      const request = { ...example(entry.request), id: randomUUID() };
      conforms(entry.request, request);
      conforms(entry.result, example(entry.result));
      const reply = await send(request);
      assert.equal(reply.id, request.id);
      assert.equal(
        reply.error?.code,
        transport === "remote" && entry["x-lane"] === "mutation"
          ? "FORBIDDEN"
          : "CAPABILITY_UNAVAILABLE",
      );
      assert.equal(reply.result, undefined);
    }
    c("swarm-capability-discovery", transport + ":" + swarmMethods.join(" "));
  }
  test("local and loopback capability queries stay usable after all disabled Swarm probes", async (t) => {
    const fixture = await nativeHostFixture(t, { deferNative: true });
    const local = await localConnection(t, fixture, ["swarmV1"]);
    assert.ok(!local.capabilities.includes("swarmV1"));
    const generation = fixture.client.generation;
    const ws = await loopbackConnection(t, local, generation, "areal-ui://app", [
      "gui-read-v1",
      "gui-write-v1",
      "deferredSendV1",
      "swarmV1",
    ]);
    assert.ok(ws.negotiated.writeMethods.includes("session.sendDeferred"));
    for (const list of [ws.negotiated.methods, ws.negotiated.writeMethods])
      assert.ok(!list.some((m) => m.startsWith("swarm.")));
    await checkSwarmGate("local", async (request) => {
      local.send(request);
      const response = await local.next();
      conforms("#/$defs/LocalResponse", response);
      return response;
    });
    await checkSwarmGate("loopback", ws.exchange);
    assert.equal((await local.request("host.status")).hostId, fixture.client.hostId);
    assert.equal((await ws.rpc("host.status", {})).hostId, fixture.client.hostId);
    c("swarm-capability-discovery", "local:hello host.status;loopback:hello host.status");
  });
  test("side.create rejects unsupported watches before admission and preserves ordinary creates", async (t) => {
    const fixture = await nativeHostFixture(t, { deferNative: true });
    const { core, service, projectId, workspace } = await nativeCoreProject(t, fixture);
    const local = await localConnection(t, fixture);
    const expectedGeneration = fixture.client.generation;
    const { thread } = await core.call("areal/thread/start", {
      requestId: randomUUID(),
      cwd: workspace,
      agentProfile: { id: "fixture", revision: "v1" },
    });
    const params = { expectedGeneration, projectId, sourceThreadId: thread.id };
    const connectSide = (...offers) =>
      loopbackConnection(
        t,
        local,
        expectedGeneration,
        "areal-nsh://app",
        ["gui-read-v1", "gui-write-v1", ...offers],
        { clientInstanceId: randomUUID(), windowEpoch: 1, projectId },
      );
    const ordinary = await connectSide();
    const method = "side.create";
    const watched = { ...params, watch: true, serviceGeneration: service.generation };
    const query = { view: "side", sourceThreadId: thread.id, includeArchived: true, limit: 30 };
    const count = async () => (await core.call("areal/conversation/list", query)).data.length;
    const readChild = async (threadId) =>
      (await core.call("thread/read", { threadId, includeTurns: true })).thread;
    const recover = (requestId) =>
      opted.rpc("side.recover", { ...params, requestId, method: "areal/side/create" });
    const request = (params, id = randomUUID()) => ({ version: 1, id, method, params });
    const deny = async (ws, input, code = "INVALID_PARAMS") => {
      const requestId = randomUUID();
      const p = { ...input, requestId, firstInput: { text: "must not start" } };
      const res = ws
        ? await ws.exchange({ version: 1, id: randomUUID(), method, params: p })
        : await local.request(method, p, false);
      assert.equal(res.error?.code, code);
      assert.deepEqual((await core.call("areal/request/read", { requestId })).data, []);
      assert.deepEqual(
        (
          await core.call("areal/conversation/list", {
            view: "side",
            sourceThreadId: thread.id,
            includeArchived: true,
            limit: 30,
          })
        ).data,
        [],
      );
      return requestId;
    };
    await deny(null, { ...watched, expectedGeneration: "stale" });
    const readOnly = await loopbackConnection(t, local, expectedGeneration, "areal-ui://app", [
      "gui-read-v1",
      "sideCreateWatchV1",
    ]);
    await deny(readOnly, watched, "FORBIDDEN");
    const windowInstanceId = randomUUID();
    const binding = { expectedGeneration, windowInstanceId, committedDocumentGeneration: 1 };
    const pageOrigin = "http://127.0.0.1:9876";
    const mint = { ...binding, pageOrigin, surface: "settings", readOnly: true };
    const ticket = async () => {
      const { bootstrapGrant } = await local.request("web.mintSurfaceBootstrap", mint);
      return local.request("web.redeemSurfaceBootstrap", { ...binding, bootstrapGrant });
    };
    const caps = ["gui-read-v1", "gui-write-v1", "surface-v2"];
    const scoped = await openLoopback(t, await ticket(), expectedGeneration, caps);
    await deny(scoped, watched, "FORBIDDEN");
    const { websocketUrl, scopedWsTicket } = await ticket();
    const extra = new WebSocket(websocketUrl, { origin: pageOrigin });
    t.after(() => extra.terminate());
    await once(extra, "open");
    const capabilities = [...caps, "sideCreateWatchV1"];
    const offer = {
      protocolVersions: [1],
      capabilities,
      ticket: scopedWsTicket,
      expectedGeneration,
    };
    extra.send(JSON.stringify({ version: 1, id: "offer", method: "hello", params: offer }));
    await deadline(once(extra, "close"));
    const udsId = await deny(null, watched);
    const wsId = await deny(ordinary, watched);
    const opted = await connectSide("sideCreateWatchV1");
    await deny(opted, { ...watched, operation: "create" });
    const optedId = await deny(opted, { ...params, watch: true });
    const create = async (ws, input, requestId = randomUUID()) => {
      const p = { ...input, requestId };
      const result = ws ? await ws.rpc(method, p) : await local.request(method, p);
      const { threadId } = result;
      assert.equal(result.requestId, requestId);
      const read = await core.call("thread/read", { threadId, includeTurns: true });
      assert.equal(read.thread.id, threadId);
      assert.equal(read.thread.conversation.origin.sourceThreadId, thread.id);
      assert.deepEqual(read.thread.turns, []);
      if (!input.watch) assert.deepEqual(result, { requestId, threadId });
      return result;
    };
    // 拒绝未占用原请求身份，也没有在连接中留下 reader。
    const children = [
      await create(null, params, udsId),
      await create(ordinary, params, wsId),
      await create(opted, { ...params, watch: false }, optedId),
    ];
    const huge = await opted.exchange({
      version: 1,
      id: "x".repeat(opted.negotiated.limits.maxFrameBytes - 512),
      method,
      params: { ...watched, requestId: randomUUID() },
    });
    assert.deepEqual(huge.result?.watchError, { code: "READ_FAILED" });
    assert.equal(huge.result.watch, undefined);
    assert.deepEqual((await readChild(huge.result.threadId)).turns, []);
    children.push(huge.result);
    const stale = await create(opted, { ...watched, serviceGeneration: expectedGeneration });
    assert.equal(stale.watchError.code, "STALE_GENERATION");
    const context = { projectId, serviceGeneration: service.generation };
    const open = async (ws, threadId, method = "session.watch") => {
      const opened = await ws.exchange({
        version: 1,
        id: randomUUID(),
        method,
        context,
        params: { threadId, view: "conversation" },
      });
      assert.equal(opened.error, undefined);
      conforms("#/$defs/ConversationOpenResult", opened.result);
      assert.equal(opened.result.threadId, threadId);
      return opened.result.subscriptionId;
    };
    const close = async (ws, subscriptionId) => {
      const closed = await ws.exchange({
        version: 1,
        id: randomUUID(),
        method: "subscription.close",
        context,
        params: { subscriptionId },
      });
      assert.equal(closed.error, undefined);
      assert.equal(closed.result.closed, true);
    };
    for (const ws of [ordinary, opted]) {
      const main = await open(ws, thread.id, "session.open");
      const subscriptions = new Set();
      for (const { threadId } of children.slice(0, ws === opted ? 3 : 4)) {
        subscriptions.add(await open(ws, threadId));
      }
      if (ws === opted) {
        const child = await create(ws, watched);
        assert.equal(child.watch?.threadId, child.threadId);
        assert.equal(child.watchError, undefined);
        const retry = request({ ...watched, requestId: child.requestId });
        assert.equal((await opted.exchange(retry)).error?.code, "COMMAND_FAILED");
        const recovered = await recover(child.requestId);
        assert.equal(recovered.threadId, child.threadId);
        assert.equal(recovered.confirmed, true);
        subscriptions.add(child.watch.subscriptionId);
        const fifth = await create(ws, watched);
        assert.deepEqual(fifth.watchError, { code: "MAX_WATCHED" });
        assert.equal(fifth.watch, undefined);
        assert.equal(await count(), 7);
      }
      subscriptions.add(main);
      assert.equal(subscriptions.size, 5);
      for (const subscriptionId of subscriptions) await close(ws, subscriptionId);
    }
    const main = await open(opted, thread.id, "session.open");
    const requestId = randomUUID();
    const concurrent = { ...watched, requestId, firstInput: { text: "one turn" } };
    for (const id of ["first", "duplicate"]) {
      opted.ws.send(JSON.stringify(request(concurrent, id)));
    }
    const replies = [];
    while (replies.length < 2) {
      const frame = JSON.parse((await deadline(opted.messages.next())).value[0].toString());
      if (frame.id) replies.push(frame);
    }
    assert.equal(new Set(replies.map((r) => r.id)).size, 2);
    assert.equal(replies.filter((r) => r.error).length, 1);
    const receipt = replies.find((r) => r.result).result;
    assert.equal(receipt.watch?.threadId, receipt.threadId, receipt.watchError?.code);
    const created = await readChild(receipt.threadId);
    assert.equal(created.turns.length, 1);
    assert.equal(created.turns[0].id, receipt.turnId);
    assert.equal((await recover(requestId)).threadId, receipt.threadId);
    assert.equal(await count(), 8);
    await close(opted, receipt.watch.subscriptionId);
    const slots = new Set();
    for (const child of children) slots.add(await open(opted, child.threadId));
    assert.equal(slots.size, 4);
    await close(opted, main);
    for (const id of slots) await close(opted, id);
    c("side-create-watch", "local:side.create;loopback:hello side.create");
  });

  test("native and desktop gateway provider writes preserve Azure settings", async (t) => {
    const fixture = await nativeHostFixture(t, { deferNative: true, isolateUserSkills: true });
    const local = await localConnection(t, fixture);
    const expectedGeneration = fixture.client.generation;
    const read = "providers.read";
    const command = "providers.command";
    const initial = await local.request(read, { expectedGeneration, operation: "list" });
    const azure = initial.definitions.find((item) => item.id === "azure-openai");
    assert.equal(azure.apiKeyHeader, "api-key");
    assert.ok(azure.apiVersion);
    const provider = {
      name: "Azure fixture",
      protocol: "responses",
      baseUrl: "https://example.invalid/openai/deployments/fixture/",
      apiKeyHeader: azure.apiKeyHeader,
      apiVersion: azure.apiVersion,
      models: [{ id: "fixture" }],
      enabled: false,
    };
    const saved = await localWrite(local, command, {
      expectedGeneration,
      operation: "save",
      expectedRevision: initial.revision,
      provider,
    });
    const { id } = saved.data.find((row) => row.name === provider.name);
    // Desktop tickets use the Remote workbench envelopes. Paired devices are denied below.
    const ws = await loopbackConnection(t, local, expectedGeneration, "areal-ui://app", [
      "gui-read-v1",
      "gui-write-v1",
    ]);
    const gateway = async (method, params, commandId) => {
      const request = { id: randomUUID(), method, params, ...(commandId && { commandId }) };
      conforms(methodRef("remote", method, "request"), request);
      const response = await ws.exchange({ version: 1, ...request });
      assert.equal(response.error, undefined);
      conforms(methodRef("remote", method, "result"), response.result);
      return response.result;
    };
    const listed = await gateway(read, { operation: "list" });
    assert.equal(listed.revision, saved.revision);
    const row = listed.data.find((item) => item.id === id);
    assert.equal(row.connection.definitionId, azure.id);
    assert.equal(row.apiKeyHeader, provider.apiKeyHeader);
    assert.equal(row.apiVersion, provider.apiVersion);
    const commandId = randomUUID();
    const apiVersion = "2025-04-01-preview";
    const updated = await gateway(
      command,
      {
        operation: "save",
        expectedRevision: listed.revision,
        provider: { ...provider, id, apiVersion },
      },
      commandId,
    );
    const receipt = CM.assertNativeMutationReceipt(updated, commandId, command);
    const after = await local.request(read, { expectedGeneration, operation: "list" });
    assert.notEqual(after.revision, listed.revision);
    assert.equal(after.revision, receipt.revision);
    assert.equal(after.data.find((item) => item.id === id).apiVersion, apiVersion);
    c(
      "provider-settings-roundtrip",
      "local:providers.read providers.command;remote:providers.read providers.command",
    );
  });

  test("archive imports are journaled only on writable native connections", async (t) => {
    const fixture = await nativeHostFixture(t, { deferNative: true, isolateUserSkills: true });
    const { projectId } = await nativeCoreProject(t, fixture);
    const local = await localConnection(t, fixture);
    const lookup = await localConnection(t, fixture);
    const expectedGeneration = fixture.client.generation;
    const method = "plugins.importArchive";
    const operation = "pluginArchiveImport";
    const list = () =>
      local.request("plugins.read", { expectedGeneration, projectId, operation: "plugins" });
    const receipt = (commandId) =>
      lookup.request("native.receipt", { expectedGeneration, commandId });
    const path = join(fixture.evidence.root, "native plugin.zip");
    const zip = (name) =>
      execFileSync("python3", [
        "-c",
        [
          "import json, sys, zipfile",
          "with zipfile.ZipFile(sys.argv[1], 'w') as z:",
          "    z.writestr('.codex-plugin/plugin.json', json.dumps(dict(name=sys.argv[2], version='1.0.0')))",
        ].join("\n"),
        path,
        name,
      ]);
    zip("denied");
    const initial = await list();
    const commandId = randomUUID();
    const input = {
      expectedGeneration,
      commandId,
      projectId,
      path,
      expectedRevision: initial.revision,
    };
    const readOnly = await loopbackConnection(t, local, expectedGeneration, "areal-ui://app", [
      "gui-read-v1",
    ]);
    assert.ok(!readOnly.negotiated.methods.includes(method));
    const request = { version: 1, id: randomUUID(), method, params: input };
    conforms(methodRef("loopback", method, "request"), request);
    assert.equal((await readOnly.exchange(request)).error.code, "FORBIDDEN");
    const binding = {
      expectedGeneration,
      windowInstanceId: randomUUID(),
      committedDocumentGeneration: 1,
    };
    const { bootstrapGrant } = await local.request("web.mintSurfaceBootstrap", {
      ...binding,
      pageOrigin: "http://127.0.0.1:9876",
      surface: "settings",
      readOnly: true,
    });
    const rMint = { ...binding, pageOrigin: "http://127.0.0.1:9876", surface: "settings" };
    const { bootstrapGrant: revokedGrant } = await local.request("web.mintSurfaceBootstrap", {
      ...rMint,
      readOnly: true,
    });
    const ticket = await local.request("web.redeemSurfaceBootstrap", {
      ...binding,
      bootstrapGrant,
    });
    const settings = await openLoopback(t, ticket, expectedGeneration, [
      "gui-read-v1",
      "gui-write-v1",
      "surface-v2",
    ]);
    assert.deepEqual(settings.negotiated.scopedSettingsCapabilities.writableOps, []);
    assert.equal((await settings.exchange(request)).error.code, "FORBIDDEN");
    const closed = once(settings.ws, "close");
    const revoked = await local.request("web.revokeSurfaceBootstrap", binding);
    await deadline(closed);
    const bad = { ...binding, bootstrapGrant: revokedGrant };
    CM.assertSurfaceRevoked(revoked, await local.request("web.redeemSurfaceBootstrap", bad, false));
    const channels = [local.request];
    for (const origin of ["areal-nsh://app", "areal-ui://app"]) {
      const { rpc, exchange, negotiated } = await loopbackConnection(
        t,
        local,
        expectedGeneration,
        origin,
        ["gui-read-v1", "gui-write-v1"],
      );
      assert.ok(negotiated.methods.includes(method));
      const params = { projectId, path, expectedRevision: initial.revision, operation };
      const manage = { id: randomUUID(), method: "manage.command", commandId, params };
      conforms(methodRef("remote", manage.method, "request"), manage, false);
      assert.equal((await exchange({ version: 1, ...manage })).error.code, "INVALID_PARAMS");
      const desktop = {
        id: randomUUID(),
        method: "desktop.command",
        params: { command: "manage", request: params },
      };
      conforms(methodRef("remote", desktop.method, "request"), desktop);
      assert.equal((await exchange({ version: 1, ...desktop })).error.code, "FORBIDDEN");
      channels.push(rpc);
    }
    assert.equal(await receipt(commandId), null);
    assert.deepEqual(await list(), initial);
    const detail = ajv.getSchema(
      "urn:areal:core-protocol:v1?resource=responses%2Fareal%2Fplugin%2FimportArchive",
    );
    for (const invoke of channels) {
      for (const desktop of [false, true]) {
        const { revision: expectedRevision } = await list();
        const name = `native-${expectedRevision}`;
        zip(name);
        const commandId = randomUUID();
        const params = {
          ...input,
          expectedRevision,
          commandId,
          ...(desktop ? { operation, requestId: commandId } : {}),
        };
        const result = await invoke(method, params);
        conforms("#/$defs/NativeMutationReceipt", result);
        assert.equal(result.commandId, commandId);
        assert.equal(result.method, method);
        assert.equal(result.submissionUnknown, false);
        assert.ok(detail(result.receipt), ajv.errorsText(detail.errors));
        assert.equal(result.receipt.name, name);
        assert.equal(result.receipt.sourceKind, "archive");
        assert.deepEqual(await receipt(commandId), result);
        assert.deepEqual(await invoke(method, params), result);
        const catalog = await list();
        assert.equal(catalog.revision, expectedRevision + 1);
        assert.ok(catalog.data.some((row) => row.id === result.receipt.id && row.name === name));
      }
    }

    // 发出后不读取原连接的回复，只从另一条认证连接查原命令。
    zip("lost-reply");
    const lost = { ...input, commandId: randomUUID(), expectedRevision: (await list()).revision };
    const sent = { version: 1, id: randomUUID(), method, params: lost };
    conforms(methodRef("local", method, "request"), sent);
    local.send(sent);
    const recovered = await until(async () => {
      const original = await receipt(lost.commandId);
      return original?.submissionUnknown === false && original;
    }, "original archive receipt");
    conforms("#/$defs/NativeMutationReceipt", recovered);
    assert.equal(recovered.commandId, lost.commandId);
    assert.equal(recovered.method, method);
    assert.ok(detail(recovered.receipt), ajv.errorsText(detail.errors));
    assert.equal(recovered.receipt.name, "lost-reply");
    const catalog = await lookup.request("plugins.read", {
      expectedGeneration,
      projectId,
      operation: "plugins",
    });
    assert.equal(catalog.revision, lost.expectedRevision + 1);
    assert.ok(catalog.data.some((row) => row.id === recovered.receipt.id));
    const aiSpec =
      "local:hello plugins.read plugins.importArchive native.receipt web.ticket web.mintSurfaceBootstrap web.redeemSurfaceBootstrap web.revokeSurfaceBootstrap;loopback:hello plugins.importArchive";
    c("archive-import-journal-and-recovery", aiSpec);

    // 夹具退出后，运行器必须能删除整个临时目录，包括 Core 封存的插件缓存。
    t.after(async () => {
      const { root } = fixture.evidence;
      for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const directory = join(entry.parentPath, entry.name);
        assert.ok((await stat(directory)).mode & 0o200, directory);
      }
    });
  });

  test("project skill writes and default selection conform on Unix and both native origins", async (t) => {
    const fixture = await nativeHostFixture(t, { deferNative: true, isolateUserSkills: true });
    const local = await localConnection(t, fixture);
    const expectedGeneration = fixture.client.generation;
    const root = join(fixture.evidence.root, "Skills Project");
    await mkdir(root);
    const receipt = await localWrite(local, "worktree.project.add", { expectedGeneration, root });
    const project = { scope: "project", projectId: receipt.projectId };
    const query = { expectedGeneration, operation: "skills", ...project };
    const saved = [];
    for (const scope of [{ scope: "user" }, project]) {
      const id = `fixture-${scope.scope}`;
      const before = await local.request("resources.command", {
        expectedGeneration,
        operation: "skills",
        ...scope,
      });
      const write = await localWrite(local, "resources.command", {
        expectedGeneration,
        operation: "skillSave",
        ...scope,
        expectedRevision: before.revision,
        id,
        name: id,
        description: "Fixture skill",
        content: "Read the project.",
      });
      const after = await local.request("resources.command", {
        expectedGeneration,
        operation: "skills",
        ...scope,
      });
      assert.equal(after.revision, write.revision);
      const { revision, name, description } = after.data.find((row) => row.id === id);
      saved.push({ id, revision, name, description });
    }
    const readSelection = async (rpc) => {
      const plain = await rpc("resources.command", { ...query, includeDefaultSelection: false });
      assert.equal(Object.hasOwn(plain, "defaultSelection"), false);
      assert.deepEqual(
        plain.data.map((row) => row.id),
        ["fixture-project"],
      );
      const { defaultSelection, ...catalog } = await rpc("resources.command", {
        ...query,
        includeDefaultSelection: true,
      });
      assert.deepEqual(catalog, plain);
      for (const skill of saved)
        assert.deepEqual(
          defaultSelection.find((row) => row.id === skill.id),
          skill,
        );
      assert.ok(defaultSelection.some((row) => row.id === "openai-skill-creator"));
      return defaultSelection;
    };
    const selected = await readSelection(local.request);
    c(
      "project-skills-write-and-selection",
      "local:worktree.project.add resources.command resources.command#defaultSelection",
    );
    for (const origin of ["areal-nsh://app", "areal-ui://app"]) {
      const { rpc } = await loopbackConnection(t, local, expectedGeneration, origin, [
        "gui-read-v1",
        "gui-write-v1",
      ]);
      assert.deepEqual(await readSelection(rpc), selected);
    }
    c(
      "project-skills-write-and-selection",
      "loopback:resources.command resources.command#defaultSelection",
    );
  });

  test("negotiated loopback sends one configured turn to a stopped project", async (t) => {
    const fixture = await nativeHostFixture(t, { deferNative: true });
    const { core, service, projectId, workspace } = await nativeCoreProject(t, fixture);
    const { thread } = await core.call("areal/thread/start", {
      requestId: randomUUID(),
      cwd: workspace,
      agentProfile: { id: "fixture", revision: "v1" },
    });
    const config = thread.desktop.configuration;
    assert.notEqual(config.options.permissionPreset, "autoReview");
    core.close();
    const host = fixture.client;
    const stopped = await host.stopProject(
      randomUUID(),
      projectId,
      service.generation,
      "cancel",
      false,
    );
    assert.equal(stopped.state, "completed");
    const project = async () =>
      (await host.status()).projects.find((p) => p.registration.projectId === projectId);
    const local = await localConnection(t, fixture);
    const { ws, messages, negotiated, exchange } = await loopbackConnection(
      t,
      local,
      host.generation,
      "areal-ui://app",
      ["gui-read-v1", "gui-write-v1", "deferredSendV1"],
    );
    for (const method of ["session.sendDeferred", "command.cancel", "command.read"])
      assert.ok(negotiated.writeMethods.includes(method));
    assert.equal((await project()).state, "stopped");
    const commandId = randomUUID();
    const context = { projectId };
    const send = {
      id: randomUUID(),
      method: "session.sendDeferred",
      commandId,
      context,
      params: {
        executionProjectId: projectId,
        threadId: thread.id,
        draftRevision: 1,
        expectedConfigRevision: config.revision,
        options: { permissionPreset: "autoReview" },
        text: "one cold turn",
      },
    };
    conforms(methodRef("remote", send.method, "request"), send);
    ws.send(JSON.stringify({ version: 1, ...send }));
    // 通知可能先于原响应到达，按原命令核对两者，不用轮询替代推送。
    let stored, accepted;
    while (!stored || !accepted) {
      const { value } = await deadline(messages.next());
      const frame = JSON.parse(value[0].toString());
      if (frame.id === send.id) {
        assert.equal(frame.error, undefined);
        stored = frame.result;
        conforms("#/$defs/RemoteDeferredReceipt", stored);
        assert.equal(stored.commandId, commandId);
        assert.equal(stored.preparationPhase, "stored");
      } else {
        assert.equal(frame.method, "command.updated");
        const receipt = frame.params.receipt;
        conforms("#/$defs/RemoteDeferredReceipt", receipt);
        assert.equal(receipt.commandId, commandId);
        assert.equal(receipt.threadId, thread.id);
        if (receipt.preparationPhase === "accepted") accepted = receipt;
        else assert.ok(["stored", "preparing", "dispatching"].includes(receipt.preparationPhase));
      }
    }
    assert.ok(accepted.receiptSequence > stored.receiptSequence);
    const read = await exchange({
      version: 1,
      id: randomUUID(),
      method: "command.read",
      context,
      params: { commandId },
    });
    assert.deepEqual(read.result, accepted);
    const current = await project();
    const next = current.service;
    assert.notEqual(next.generation, service.generation);
    const { connectProject } = await import("../../../scripts/core-ws-client.mjs");
    const resumed = await connectProject(fixture.home, { project: current, service: next });
    t.after(() => resumed.close());
    const result = await resumed.call("thread/read", { threadId: thread.id, includeTurns: true });
    assert.deepEqual(
      result.thread.turns.map((turn) => turn.id),
      [accepted.turnId],
    );
    assert.equal(result.thread.desktop.configuration.revision, config.revision + 1);
    assert.equal(result.thread.desktop.configuration.options.permissionPreset, "autoReview");
  });

  test("writable window-bound loopback hello matches the schema for both native origins", async (t) => {
    const fixture = await nativeHostFixture(t, { deferNative: true });
    const local = await localConnection(t, fixture);
    const expectedGeneration = fixture.client.generation;
    const root = join(fixture.evidence.root, "Window Project");
    await mkdir(root);
    const receipt = await localWrite(local, "worktree.project.add", { expectedGeneration, root });
    for (const origin of ["areal-nsh://app", "areal-ui://app"]) {
      const binding = {
        clientInstanceId: randomUUID(),
        windowEpoch: 1,
        projectId: receipt.projectId,
      };
      const { negotiated, exchange } = await loopbackConnection(
        t,
        local,
        expectedGeneration,
        origin,
        ["gui-read-v1", "gui-write-v1"],
        binding,
      );
      assert.equal(negotiated.hostId, fixture.client.hostId);
      assert.ok(negotiated.writeMethods.includes("project.activate"));
      assert.ok(negotiated.writeMethods.includes("schedules.list"));
      for (const method of ["session.sendDeferred", "command.cancel"]) {
        assert.ok(!negotiated.writeMethods.includes(method));
        const deferred = schema.$defs[methodRef("remote", method, "request").slice(8)].examples[0];
        const commandId = randomUUID();
        const unavailable = await exchange({
          version: 1,
          ...deferred,
          commandId,
          context: { projectId: receipt.projectId },
          params: { ...deferred.params, executionProjectId: receipt.projectId },
        });
        assert.equal(unavailable.error?.code, "CAPABILITY_UNAVAILABLE");
        assert.equal(unavailable.error.commandId, commandId);
        assert.equal(unavailable.error.submissionUnknown, false);
      }
      const settled = await local.request("terminals.settle", {
        expectedGeneration,
        ownerNonce: local.ownerNonce,
        ...binding,
      });
      assert.equal(settled.cleanupConfirmed, true);
    }
    const wsSc = "window-bound-loopback-hello-and-settle";
    c(wsSc, "local:worktree.project.add web.ticket terminals.settle;loopback:hello");
  });

  test("actual local Host hello, status, status notification and strict envelope match the schema", async (t) => {
    const fixture = await nativeHostFixture(t, { deferNative: true });
    const local = await localConnection(t, fixture);
    const before = await local.request("host.status");
    const expectedGeneration = fixture.client.generation;
    const resources = await local.request("resources.status", { expectedGeneration });
    assert.equal(resources.blockScope, "none");
    assert.equal(resources.blocksLifecycle, false);
    assert.deepEqual(
      await local.request("resources.command", { expectedGeneration, operation: "status" }),
      resources,
    );
    const { rpc: resourceRpc } = await loopbackConnection(
      t,
      local,
      expectedGeneration,
      "areal-nsh://app",
      ["gui-read-v1", "gui-write-v1"],
    );
    const status = await resourceRpc("resources.status", { expectedGeneration });
    assert.deepEqual(
      await resourceRpc("resources.command", { expectedGeneration, operation: "status" }),
      status,
    );
    assert.equal(status.blocksLifecycle, false);
    c(
      "local-status-and-loopback-shell-subscription",
      "local:resources.command#status;loopback:resources.command#status",
    );
    const subscription = await local.request("host.subscribe");
    assert.equal(subscription.sequence, 0);
    const workspace = join(fixture.evidence.root, "Protocol Project");
    await mkdir(workspace);
    await fixture.register(randomUUID(), {
      id: randomUUID().replaceAll("-", "").slice(0, 24),
      root: workspace,
    });
    const event = await local.next();
    assert.equal(event.method, "host.statusChanged");
    conforms(schema["x-current"].local.events[event.method]?.schema, event);
    assert.equal(event.params.subscriptionId, subscription.subscriptionId);
    assert.equal(event.params.sequence, 1);
    assert.notDeepEqual(event.params.status, before);

    const endpoint = await local.request("web.endpoint");
    const { rpc, messages, negotiated } = await loopbackConnection(
      t,
      local,
      endpoint.generation,
      "areal-ui://app",
      ["gui-read-v1"],
    );
    assert.equal(negotiated.writeMethods, undefined);
    const watch = {
      version: 1,
      id: randomUUID(),
      method: "session.watch",
      context: { projectId: "project" },
      params: { threadId: "child", view: "conversation", mode: "persisted" },
    };
    const watchRequest = methodRef("loopback", watch.method, "request");
    conforms(watchRequest, watch);
    conforms(watchRequest, { ...watch, params: { ...watch.params, mode: "auto" } }, false);
    conforms(
      methodRef("loopback", "session.openPersisted", "request"),
      { ...watch, method: "session.openPersisted" },
      false,
    );
    const subscribed = await rpc("shell.subscribe", {});
    assert.ok(subscribed.snapshot.projects.length > 0);
    assert.ok(subscribed.snapshot.projects.every((project) => project.summaries.state !== "fresh"));
    const nextWorkspace = join(fixture.evidence.root, "Second Protocol Project");
    await mkdir(nextWorkspace);
    await fixture.register(randomUUID(), {
      id: randomUUID().replaceAll("-", "").slice(0, 24),
      root: nextWorkspace,
    });
    const localUpdate = await local.next();
    conforms(schema["x-current"].local.events[localUpdate.method]?.schema, localUpdate);
    const {
      value: [bytes],
    } = await deadline(messages.next());
    const update = JSON.parse(bytes.toString());
    assert.equal(update.method, "shell.updated");
    conforms(schema["x-current"].loopback.events[update.method], update);
    assert.equal(update.params.sequence, 1);
    assert.equal(update.params.subscriptionId, subscribed.subscriptionId);
    assert.deepEqual(
      update.params.delta.projects.upsert.map((project) => project.workspace),
      [nextWorkspace],
    );
    assert.equal(update.params.snapshot, undefined);
    const after = await local.request("host.status");
    assert.equal(
      after.projects.some((project) => project.state === "ready"),
      false,
    );
    assert.deepEqual(
      await rpc("shell.unsubscribe", { subscriptionId: subscribed.subscriptionId }),
      { closed: true },
    );
    const lsSpec =
      "local:host.status resources.status resources.command host.subscribe web.endpoint web.ticket;loopback:hello resources.status resources.command shell.subscribe shell.unsubscribe";
    c("local-status-and-loopback-shell-subscription", lsSpec);

    const invalid = await localConnection(t, fixture);
    const request = {
      version: 1,
      id: randomUUID(),
      method: "host.status",
      params: {},
      unexpected: true,
    };
    conforms(methodRef("local", request.method, "request"), request, false);
    invalid.send(request);
    assert.equal(
      await invalid.next(),
      undefined,
      "actual Host closes an invalid envelope connection",
    );
  });

  async function pairedProject(t, holdModel = false) {
    const relay = await relayFixture(t);
    const fixture = await nativeHostFixture(t);
    const native = await nativeCoreProject(t, fixture, { holdModel });
    await fixture.remote.control({
      operation: "enable",
      relay: relay.origin,
      code: relay.admin("enrollment").code,
      confirmed: true,
    });
    await until(
      async () => (await fixture.remote.refresh()).connected,
      "native Host joins real Relay",
    );
    const remote = await remoteConnection(t, fixture, relay, native.alias);
    return { relay, fixture, native, remote };
  }

  test("paired controls update only the requested Core queue and preserve receipts", async (t) => {
    const { native, remote } = await pairedProject(t, true);
    const { thread } = await native.core.call("areal/thread/start", {
      requestId: randomUUID(),
      cwd: native.workspace,
      agentProfile: { id: "fixture", revision: "v1" },
    });
    const threadId = thread.id;
    const context = {
      projectId: native.alias,
      gatewayGeneration: remote.active.gatewayGeneration,
      grantRevision: remote.active.grantRevision,
      serviceGeneration: native.service.generation,
    };
    // 空队列不会进入暂停状态。挂起首轮，让同一条排队消息覆盖暂停和恢复。
    const turn = (text) => ({
      requestId: randomUUID(),
      threadId,
      expectedConfigRevision: thread.desktop.configuration.revision,
      input: [{ type: "text", text }],
    });
    const marker = randomUUID();
    await native.core.call("areal/turn/start", turn(marker));
    const held = await native.waitForModel(marker);
    try {
      const queued = await native.core.call("areal/turn/enqueue", turn("queued"));
      const method = "session.control";
      const scenario = "session-control-and-readback";
      const queue = () => native.core.call("areal/queue/list", { threadId });
      const initial = await queue();
      assert.equal(initial.paused, false);
      const control = (operation) => ({
        method,
        commandId: randomUUID(),
        context,
        params: { threadId, operation, expectedRevision: initial.revision, values: {} },
      });
      const deniedControl = control("queuePause");
      deniedControl.params.values = { queueItemId: "unexpected" };
      assert.equal((await remote.rpc(deniedControl, false)).error?.code, "INVALID_PARAMS");
      assert.deepEqual(await queue(), initial);
      c(scenario, "remote:session.control#denied");
      for (const operation of ["queuePause", "queueResume"]) {
        const request = control(operation);
        const accepted = await remote.rpc(request);
        CM.assertRemoteCommandReceipt(accepted, request.commandId);
        const current = await queue();
        assert.equal(current.items[0].id, queued.queueItemId);
        assert.equal(current.items[0].status, "pending");
        assert.equal(current.paused, operation === "queuePause");
        const read = await remote.rpc({
          method: "command.read",
          context: { projectId: native.alias },
          params: { commandId: request.commandId },
        });
        assert.deepEqual(read.result, accepted.result);
        c(scenario, "remote:session.control#" + operation);
      }
      c(scenario, "remote:session.control");
      const removed = control("queueRemove");
      removed.params.values = { queueItemId: queued.queueItemId };
      CM.assertRemoteCommandReceipt(await remote.rpc(removed), removed.commandId);
      assert.equal((await queue()).items[0].status, "removed");
      c(scenario, "remote:session.control#queueRemove");
    } finally {
      held.release();
    }
  });

  test(
    "actual native Host over Relay preserves Remote strictness, UTF8 send and paged body",
    { timeout: 180000 },
    async (t) => {
      const { relay, fixture, native, remote } = await pairedProject(t);
      const denied = await remote.rpc(
        {
          method: "manage.command",
          commandId: randomUUID(),
          params: {
            operation: "pluginArchiveImport",
            projectId: native.alias,
            path: join(fixture.evidence.root, "remote.zip"),
            expectedRevision: 0,
          },
        },
        false,
      );
      assert.equal(denied.error.code, "FORBIDDEN");
      c("remote-manage-command-denial", "remote:manage.command manage.command#pluginArchiveImport");
      const described = await remote.rpc({ method: "host.describe", params: {} });
      assert.deepEqual(described.result.methods, remote.active.methods);
      const listed = await remote.rpc({ method: "project.list", params: {} });
      const project = listed.result.projects.find((entry) => entry.projectId === native.alias);
      assert.ok(project);
      assert.equal(project.connectionState, "online");
      const created = await native.core.call("areal/thread/start", {
        requestId: randomUUID(),
        cwd: native.workspace,
        agentProfile: { id: "fixture", revision: "v1" },
      });
      const threadId = created.thread.id;
      const readContext = { projectId: native.alias, extraReadContext: true };
      const opened = await remote.rpc({
        method: "session.open",
        params: { threadId },
        context: readContext,
      });
      assert.equal(opened.result.snapshot.threadId, threadId);
      const context = {
        projectId: native.alias,
        gatewayGeneration: remote.active.gatewayGeneration,
        grantRevision: remote.active.grantRevision,
        serviceGeneration: project.serviceGeneration,
      };
      const params = {
        threadId,
        expectedConfigRevision: opened.result.snapshot.configRevision,
        text: "hello",
      };
      for (const request of [
        { method: "host.describe", params: {}, extraEnvelope: true },
        {
          method: "session.send",
          params: { ...params, extraParams: true },
          context,
          commandId: randomUUID(),
        },
        {
          method: "session.send",
          params,
          context: { ...context, extraContext: true },
          commandId: randomUUID(),
        },
        { method: "project.list", params: {}, context: readContext },
      ]) {
        const rejected = await remote.rpc(request, false);
        assert.equal(rejected.error?.code, "INVALID_PARAMS");
      }
      const text = "界".repeat(21845) + "x";
      assert.equal(Buffer.byteLength(text), 65536);
      const tooLong = await remote.rpc(
        {
          method: "session.send",
          params: { ...params, text: text + "x" },
          context,
          commandId: randomUUID(),
        },
        false,
      );
      assert.equal(tooLong.error?.code, "INVALID_PARAMS");
      const firstCommandId = randomUUID();
      const sent = await remote.rpc({
        method: "session.send",
        params: { ...params, text },
        context,
        commandId: firstCommandId,
      });
      CM.assertRemoteCommandReceipt(sent, firstCommandId, true);
      let thread;
      await until(async () => {
        thread = (await native.core.call("thread/read", { threadId, includeTurns: true })).thread;
        return thread.turns.length === 1 && thread.turns[0].status === "completed";
      }, "original UTF8 boundary turn completes");
      const history = await remote.rpc({
        method: "session.history",
        params: { threadId, limit: 100 },
        context: readContext,
      });
      const turn = thread.turns[0];
      CM.assertRemoteHistory(history, threadId, turn.id);
      const item = turn.items.find((entry) => entry.type === "userMessage");
      let cursor,
        offset = 0,
        encoded = "",
        pages = 0,
        totalBytes;
      do {
        const response = await remote.rpc({
          method: "session.body",
          context: readContext,
          params: { threadId, turnId: turn.id, itemId: item.id, ...(cursor ? { cursor } : {}) },
        });
        assert.equal(response.error, undefined);
        const body = response.result.body;
        totalBytes ??= body.totalBytes;
        assert.equal(body.totalBytes, totalBytes);
        assert.equal(body.offset, offset);
        assert.ok(Buffer.byteLength(body.chunk) <= 32768);
        offset += Buffer.byteLength(body.chunk);
        encoded += body.chunk;
        cursor = response.result.nextCursor;
        pages++;
        assert.ok(pages <= 4, "body page traversal stays within this known payload");
      } while (cursor);
      assert.ok(pages > 1, "actual UTF8 body crossed the page budget");
      assert.equal(offset, totalBytes);
      const decoded = JSON.parse(encoded);
      assert.equal(decoded.content.map((part) => part.text ?? "").join(""), text);
      assert.ok(!remote.active.readMethods?.includes("project.models.page"));
      const catalog = await remoteConnection(t, fixture, relay, native.alias, [
        "gui-read-v1",
        "modelsCatalogV1",
        "swarmV1",
      ]);
      assert.deepEqual(catalog.active.negotiatedCapabilities, ["gui-read-v1", "modelsCatalogV1"]);
      assert.ok(catalog.active.readMethods.includes("project.models.page"));
      assert.equal(catalog.active.methods.length, 26);
      assert.ok(!catalog.active.readMethods.some((m) => m.startsWith("swarm.")));
      await checkSwarmGate("remote", catalog.rpc);
      const description = await catalog.rpc({ method: "host.describe", params: {} });
      assert.deepEqual(description.result.readMethods, catalog.active.readMethods);
      assert.deepEqual(
        description.result.negotiatedCapabilities,
        catalog.active.negotiatedCapabilities,
      );
      c("swarm-capability-discovery", "remote:host.describe");
      const shared = await remoteConnection(t, fixture, relay, native.alias, ["gui-read-v1"]);
      assert.ok(!shared.active.readMethods.includes("project.models.page"));
      assert.deepEqual(shared.active.negotiatedCapabilities, ["gui-read-v1"]);
      assert.equal(shared.active.authorityHostId, (await fixture.client.status()).hostId);
      const shell = await shared.rpc({ method: "shell.subscribe", params: {} });
      assert.ok(
        shell.result.snapshot.projects.some((entry) => entry.projectId === native.projectId),
      );
      const nativeContext = {
        projectId: native.projectId,
        serviceGeneration: project.serviceGeneration,
      };
      const openedNative = await shared.rpc({
        method: "session.open",
        context: nativeContext,
        params: { threadId, view: "conversation" },
      });
      assert.equal(openedNative.result.projectId, native.projectId);
      const authoritativeNative = await native.core.call("areal/thread/observe", {
        threadId,
        mode: "conversation",
        maxBytes: 131072,
      });
      assert.deepEqual(openedNative.result.snapshot.thread, authoritativeNative.thread);
      assert.deepEqual(
        (
          await shared.rpc({
            method: "subscription.close",
            context: nativeContext,
            params: { subscriptionId: openedNative.result.subscriptionId },
          })
        ).result,
        { closed: true },
      );
      assert.deepEqual(
        (
          await shared.rpc({
            method: "shell.unsubscribe",
            params: { subscriptionId: shell.result.subscriptionId },
          })
        ).result,
        { closed: true },
      );
      fixture.evidence.protocolConformance = {
        transport: "real Host/Relay/Noise",
        utf8TextBytes: Buffer.byteLength(text),
        bodyPages: pages,
        bodyBytes: offset,
      };
      const writer = await remoteConnection(t, fixture, relay, native.alias, [
        "gui-read-v1",
        "gui-write-v1",
      ]);
      assert.ok(!writer.active.negotiatedCapabilities.includes("deferredSendV1"));
      for (const request of [
        { method: "providers.read", params: { operation: "detectLocal" } },
        {
          method: "providers.command",
          commandId: randomUUID(),
          params: {
            operation: "importLocalSource",
            localSource: "codex-cli",
            expectedRevision: "fixture",
          },
        },
      ]) {
        const denied = await writer.rpc(request);
        assert.equal(denied.error?.code, "FORBIDDEN");
        assert.equal(denied.result, undefined);
      }
      c("paired-provider-denial", "remote:providers.read providers.command");
      const models = await writer.rpc({
        method: "project.models",
        context: { projectId: native.projectId },
        params: {},
      });
      assert.ok(models.result.models.length > 0);
      const commandId = randomUUID();
      const cold = { projectId: native.projectId };
      const blocked = await writer.rpc({
        method: "session.sendDeferred",
        context: cold,
        params: { ...params, executionProjectId: native.projectId, draftRevision: 1 },
        commandId,
      });
      assert.equal(blocked.error?.code, "CAPABILITY_UNAVAILABLE");
      assert.equal(blocked.error.commandId, commandId);
      assert.equal(blocked.error.submissionUnknown, false);
      const cancel = await writer.rpc({
        method: "command.cancel",
        context: cold,
        params: { executionProjectId: native.projectId, threadId },
        commandId,
      });
      assert.equal(cancel.error?.code, "CAPABILITY_UNAVAILABLE");
      assert.equal(cancel.error.commandId, commandId);
      assert.equal(cancel.error.submissionUnknown, false);
      const miss = await writer.rpc({
        method: "command.read",
        context: cold,
        params: { commandId },
      });
      assert.equal(miss.result.commandId, commandId);
      assert.equal(miss.result.admissionState, "notFound");
      assert.equal(miss.result.preparationPhase, undefined);
      const submitted = await writer.rpc({
        method: "session.send",
        context: {
          ...context,
          projectId: native.projectId,
          gatewayGeneration: writer.active.gatewayGeneration,
          grantRevision: writer.active.grantRevision,
        },
        params: { ...params, text: "shared canonical identity" },
        commandId,
      });
      CM.assertRemoteCommandReceipt(submitted, commandId, true);
      for (const projectId of [native.projectId, native.alias]) {
        const receipt = await writer.rpc({
          method: "command.read",
          context: { projectId },
          params: { commandId },
        });
        CM.assertRemoteCommandReceipt(receipt, commandId, submitted.result.nativeRequestId);
      }
      await until(async () => {
        const result = await native.core.call("thread/read", { threadId, includeTurns: true });
        return result.thread.turns.length === 2 && result.thread.turns[1].status === "completed";
      }, "shared canonical submission reaches Core and completes");
      c(
        "deferred-send-fallback",
        "remote:session.sendDeferred command.cancel command.read session.send",
      );
      const allRemote =
        "remote:host.describe project.list session.open session.send session.history session.body shell.subscribe shell.unsubscribe subscription.close project.models command.read";
      c("remote-relay-utf8-send-and-paged-body", allRemote);
    },
  );
  test("Rust-only changes require operation-specific evidence on the unchanged schema", () => {
    for (const [file, probe] of [
      ["gateway/controls.rs", "remote:session.control#queuePause"],
      ["gateway/session.rs", "remote:session.control#queueRemove"],
      ["resources.rs", "loopback:resources.command#defaultSelection"],
      ["native_desktop.rs", "local:resources.status"],
      ["manage_service.rs", "loopback:plugins.importArchive"],
      ["workbench_route.rs", "remote:manage.command#pluginArchiveImport"],
      ["loopback.rs", "loopback:hello"],
      ["server.rs", "local:hello"],
    ]) {
      const paths = ["core/host/src/" + file];
      const check = (ex) => CM.verifyDiffMappedConformance(schema, schema, ex, undefined, paths);
      const full = check(executedMethods);
      assert.equal(full.ok, true, full.message);
      const partial = new Map(executedMethods);
      partial.delete(probe);
      assert.ok(
        check(partial).notExecuted.some((msg) => msg.startsWith(probe + " [")),
        probe,
      );
    }
  });
  test("diff-mapped conformance manifest covers schema and implementation changes", () => {
    CM.assertLiveConformance(schema, executedMethods);
  });
}

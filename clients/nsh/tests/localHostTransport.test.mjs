import "./sideSessionVectors.mjs";
import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { test } from "node:test";
import { validateDesktopCommandReceipt } from "../../client-ts/generated/host-protocol.ts";
import protocol from "../../../schemas/areal-host-protocol-v1.json" with { type: "json" };

const Ajv = createRequire(import.meta.url)("ajv/dist/2020.js");
const ajv = new Ajv({ strict: false, logger: false });
ajv.addFormat("uuid", /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);

// Node 直接运行 NSH 的 TS 源码，只替换原生模块，保留真实握手、请求组装和序列化。
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === "areal-nsh-native" || name === "websocket" || name === "nsh") {
      const source =
        "export class SessionBridge { static confirmNativeParent() { return true; } static releaseNativeParent() {} static async localSettings() { throw Error(this.failure); } } export const Storage = { getItem: async () => null }, connect = undefined, signal = value => Object.assign(() => value, { set: next => { value = next; } })";
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
    }
    return next(name.startsWith(".") && !name.endsWith(".ts") ? name + ".ts" : name, context);
  },
});
const { createOrdinaryHostWsAdapter } = await import("../transports/localHostTransport");
const { searchWorkspace, readWorkspaceStatus } = await import("../features/files/workspace");
const { workspace } = await import("../features/diff/workspace");
const { commands } = await import("../app-shell/commands");
const { nativeGateway } = await import("../transports/nativeDesktop");
const { terminalWindow } = await import("../transports/windowTerminal");
const { windowChannel } = await import("../features/terminal/windowChannel");
const { Session, reconcile } = await import("../features/terminal/session");
const { localizedStatus } = await import("../shared/i18n");
const { SessionBridge } = await import("areal-nsh-native");
const { DraftComposer } = await import("../features/chat/composer/draft");
const { Composer } = await import("../features/chat/composer/controller");
const { createSchedulesStore } = await import("../features/tasks/schedulesStore");
const { resolveNativeTaskRunJump } = await import("../features/tasks/tasksController");
hooks.deregister();

const context = {
  projectId: "project",
  serviceGeneration: "service",
  gatewayGeneration: "gateway",
  grantRevision: 0,
};
const connection = { connectionId: "connection", gatewayGeneration: context.gatewayGeneration };
const hello = {
  ...connection,
  version: 1,
  transport: "loopback",
  hostId: "host",
  generation: context.gatewayGeneration,
  scopes: ["observe", "submit", "approve", "manage"],
  methods: ["session.open", "shell.subscribe"],
  writeMethods: [
    "attention.read",
    "session.create",
    "session.control",
    "turn.stop",
    "interaction.respond",
    "manage.command",
    "library.command",
    "session.send",
    "command.read",
  ],
  negotiatedCapabilities: [
    "gui-read-v1",
    "gui-write-v1",
    "sessionOpenAutoV1",
    "conversationTextAppendV1",
  ],
};

async function transport(t, ticket = {}, options, handshake = hello, replyError, activation, replyResult) {
  const frames = [];
  let deliver;
  const host = createOrdinaryHostWsAdapter(
    () => ({
      origin: "http://127.0.0.1:1",
      websocketUrl: "ws://127.0.0.1:1/host/socket",
      hostId: hello.hostId,
      generation: hello.generation,
      principal: "test",
      ...ticket,
      ticket: "a".repeat(64),
    }),
    async () => ({
      read: () =>
        new Promise((resolve) => {
          deliver = resolve;
        }),
      async close() {
        deliver(null);
      },
      get closeCode() { return options?.closeCode ?? null; },
      write(raw) {
        const frame = JSON.parse(raw);
        if (frame.method === "session.create" && options?.failCreate) throw Error("socket closed");
        if (frame.method === "session.sendDeferred" && options?.failWrite) throw Error("closed");
        if (options?.socketWrite) return options.socketWrite(frame, () => this.respond(frame));
        return this.respond(frame);
      },
      async respond(frame) {
        const { id, method, commandId } = frame;
        if (commandId && hello.writeMethods.includes(method)) frames.push(frame);
        const error = replyError?.(frame);
        if (error) return deliver(JSON.stringify({ version: 1, id, error }));
        const custom = replyResult?.(frame);
        if (custom !== undefined) {
          const result = custom instanceof Promise ? await custom : custom;
          return deliver(JSON.stringify({ version: 1, id, result }));
        }
        const result =
          method === "project.activate" ? activation :
          method === "hello"
            ? handshake
            : method === "shell.subscribe"
              ? { ...connection, subscriptionId: "shell", snapshot: {} }
              : method === "attention.read"
                ? { ...context, ...frame.params, status: "pending", complete: true, kind: "approval",
                    reviewToken: "a".repeat(64), effectiveArguments: {}, argumentsDigest: "a".repeat(64) }
              : method === "project.models"
                ? { projectId: context.projectId, gatewayGeneration: context.gatewayGeneration,
                    models: [{ providerId: "p", modelId: "configured", available: true },
                      { providerId: "p", modelId: "blocked", available: false, unavailableReason: "offline" }] }
              : method === "session.open"
                ? {
                    ...connection,
                    projectId: context.projectId,
                    serviceGeneration: context.serviceGeneration,
                    threadId: "thread",
                    subscriptionId: "session",
                    ...(handshake.negotiatedCapabilities.includes("persistedHistoryV1")
                      ? { access: { kind: "persisted", snapshotId: "snapshot" } } : {}),
                    snapshot: { thread: { id: "thread" } },
                  }
                : { commandId, method, admissionState: "accepted", submissionUnknown: false, threadId: "thread" };
        deliver(JSON.stringify({ version: 1, id, result }));
      },
    }),
    options,
  );
  t.after(() => host.close());
  await host.subscribeShell(() => {});
  return { host, frames, push: frame => deliver(JSON.stringify(frame)) };
}

const desktopMethod = "desktop.command";
const directoryParams = { command: "projectless", request: { operation: "directory" } };
const createParams = { command: "manage", request: { operation: "taskCreate", projectId: "project" } };
const taskSummary = {
  id: "task-1", revision: 0, objective: "Nightly check", mode: "scheduled",
  paused: false, cancelled: false, runs: [],
};

async function desktopWrite(t, params, commandId, response) {
  const handshake = { ...hello, writeMethods: [...hello.writeMethods, desktopMethod] };
  const writes = [];
  const { host } = await transport(t, {}, undefined, handshake, undefined, undefined, frame => {
    if (frame.method !== desktopMethod) return;
    writes.push(frame);
    return response;
  });
  t.after(() => {
    assert.equal(writes.length, 1);
    assert.equal(writes[0].commandId, undefined);
    assert.equal(writes[0].params.request.requestId, commandId);
  });
  return host.workbenchWrite(desktopMethod, params, { commandId, expectedConnectionId: hello.connectionId });
}

const continueParams = { command: "continue", request: {
  projectId: "project", threadId: "thread", expectedTurnId: "paused", expectedConfigRevision: 3,
} };
const resumed = { id: "resumed", status: "inProgress", continuedFromTurnId: "paused" };
test("desktop.command continue accepts Core turn admission without echoed IDs", async t => {
  const commandId = crypto.randomUUID();
  const receipt = { turn: resumed };
  assert.deepEqual(await desktopWrite(t, continueParams, commandId, receipt), {
    commandId, method: desktopMethod, admissionState: "accepted", submissionUnknown: false, receipt,
  });
});

for (const [field, value] of Object.entries({
  requestId: "foreign", commandId: "foreign", threadId: "foreign", accepted: false,
  turn: { ...resumed, continuedFromTurnId: "other" },
})) {
  test(`desktop.command continue rejects conflicting ${field}`, async t => {
    const commandId = crypto.randomUUID();
    const receipt = { requestId: commandId, turn: resumed, [field]: value };
    await assert.rejects(desktopWrite(t, continueParams, commandId, receipt), {
      commandId, submissionUnknown: true, method: desktopMethod,
    });
  });
}

for (const [name, params, payload] of [
  ["empty receipt", directoryParams, () => ({ receipt: {} })],
  ["negative receipt", directoryParams, () => ({ receipt: { accepted: false } })],
  ["receipt echoing only the ID", directoryParams, requestId => ({ receipt: { requestId } })],
  ["rejected admission", directoryParams, () => ({ admissionState: "rejected" })],
  ["fractional task revision", createParams, () => ({ ...taskSummary, revision: 0.5 })],
]) {
  test(`desktop.command keeps ${name} UNKNOWN despite a matching requestId`, async t => {
    const commandId = crypto.randomUUID();
    const response = { requestId: commandId, ...payload(commandId) };
    const unknown = { submissionUnknown: true, commandId, method: desktopMethod };
    assert.throws(() => validateDesktopCommandReceipt(response, commandId, desktopMethod, params), unknown);
    await assert.rejects(desktopWrite(t, params, commandId, response), unknown);
  });
}

for (const [name, params, payload] of [
  ["explicit acceptance", directoryParams, requestId => ({ requestId, accepted: true })],
  ["task summary without echoed ID", createParams, () => taskSummary],
]) {
  test(`desktop.command accepts ${name}`, async t => {
    const commandId = crypto.randomUUID();
    const response = payload(commandId);
    const result = await desktopWrite(t, params, commandId, response);
    assert.deepEqual(result, validateDesktopCommandReceipt(response, commandId, desktopMethod, params));
    assert.equal(result.admissionState, "accepted");
    assert.equal(result.submissionUnknown, false);
    assert.deepEqual(result.receipt, response);
  });
}

test("projectless refresh rejects a foreign subscription and malformed catalog", async t => {
  let subscribed = false;
  const { host } = await transport(t, { principal: "local-desktop", nativeParent: "parent" }, undefined,
    { ...hello, methods: [...hello.methods, "projectless.command"] }, undefined, undefined, frame => {
      if (frame.method === "projectless.command") return null;
      if (frame.method === "shell.subscribe") {
        if (subscribed) return { ...connection, connectionId: "old", subscriptionId: "stale", snapshot: {} };
        subscribed = true;
      }
    });
  await assert.rejects(host.projectlessCatalog(), /Invalid projectless catalog/);
  await assert.rejects(host.refreshShell(), /RESYNC_REQUIRED/);
});

function checkFrame(frame, method) {
  // 与 loopback.rs 一致，剥离本机版本号后按 Gateway 对应方法校验。
  const { version, ...request } = frame;
  assert.equal(version, 1);
  const ref = protocol["x-current"].remote.methods[method].request;
  const validate = ajv.compile({ $defs: protocol.$defs, $ref: ref });
  assert.ok(validate(request), ajv.errorsText(validate.errors));
  assert.ok(request.commandId);
}

test("draft firstMessage is a single schema-valid create and hands off only subsequent input", async t => {
  let finish;
  const received = Promise.withResolvers();
  const { host, frames } = await transport(t, {}, undefined, hello, undefined, undefined, frame => {
    if (frame.method === "shell.subscribe") return { ...connection, subscriptionId: "shell", snapshot: { projects: [context] } };
    if (frame.method !== "session.create") return;
    return new Promise(resolve => {
      finish = () => resolve({ commandId: frame.commandId, method: frame.method,
        admissionState: "accepted", submissionUnknown: false, threadId: "new-thread", turnId: "first-turn",
        target: { requestId: frame.commandId, projectId: context.projectId } });
      received.resolve();
    });
  });
  const model = { providerId: "provider", modelId: "model" };
  const draft = new DraftComposer(host, context, "/root");
  draft.change({ text: "first", model, permission: "autoReview", effort: "high" });
  const sending = draft.submit({ ...context, features: { permissionPresets: true },
    models: [{ ...model, available: true, reasoningEffortOptions: ["high"] }] });
  await Promise.race([sending, received.promise]);
  assert.equal(draft.editor.text, "");
  draft.change({ text: "second" });
  finish();
  await sending;
  assert.equal(frames.length, 1);
  checkFrame(frames[0], "session.create");
  const { params, commandId } = frames[0];
  assert.equal(params.requestId, commandId);
  assert.deepEqual(params.firstMessage, { text: "first" });
  assert.deepEqual(params.model, model);
  assert.equal(params.parameters.reasoningEffort, "high");
  assert.equal(params.options.permissionPreset, "autoReview");
  assert.deepEqual(draft.pendingHandoff(), { text: "second" });
  assert.equal(draft.canHandoff, true);
});

test("shell create carries the supplied generation before opening a thread", async (t) => {
  const { host, frames } = await transport(t);
  const { projectId, serviceGeneration } = context;
  const group = { project: { projectId, serviceGeneration }, rows: [] };
  await commands(
    host,
    () => [group],
    () => {},
    () => {},
  ).run(group);
  checkFrame(frames[0], "session.create");
  assert.deepEqual(frames[0].context, context);
  await assert.rejects(host.command("session.create", { projectId }), { submissionUnknown: false });
  assert.equal(frames.length, 1);
});

test("create cannot borrow an open thread's generation for another project", async (t) => {
  const { host, frames } = await transport(t);
  await host.openThread(context.projectId, "thread");
  const projectId = "other-project";
  await assert.rejects(host.command("session.create", { projectId }), { submissionUnknown: false });
  assert.equal(frames.length, 0);

  const serviceGeneration = "other-generation";
  await host.command("session.create", { projectId, serviceGeneration });
  assert.equal(frames.length, 1);
  checkFrame(frames[0], "session.create");
  assert.deepEqual(frames[0].context, { ...context, projectId, serviceGeneration });
});

test("live session mutations inherit the selected project generation", async (t) => {
  const { host, frames } = await transport(t);
  const { projectId } = context;
  const opened = await host.openThread(projectId, "thread");
  const actions = host.actions(opened.identity);
  await host.command("session.create", { projectId });
  await actions.configure(0, { model: { providerId: "provider", modelId: "model" } });
  await actions.interrupt("turn");
  await actions.respond(
    await actions.review({ turnId: "turn", interactionId: "question" }),
    "allowOnce",
  );
  await host.sendTurn({
    ...opened.identity,
    requestId: crypto.randomUUID(),
    text: "hello",
    expectedConfigRevision: 0,
  });
  for (const method of [
    "session.create",
    "session.control",
    "turn.stop",
    "interaction.respond",
    "session.send",
  ]) {
    const frame = frames.shift();
    checkFrame(frame, method);
    assert.deepEqual(frame.context, context);
  }
});

test("sidebar mutations keep projectId in params without session context", async (t) => {
  const { host, frames } = await transport(t);
  const target = {
    projectId: "alias",
    sourceId: "source",
    threadId: "thread",
    serviceGeneration: "service",
  };
  await host.command("manage.command", { ...target, operation: "archive" });
  await host.command("library.command", { ...target, operation: "pinThread", pinned: true });
  checkFrame(frames[0], "manage.command");
  checkFrame(frames[1], "library.command");
});

test("local desktop distinguishes native settings, terminal grants and native task readiness", async (t) => {
  for (const bundled of [false, true]) {
    const { host } = await transport(t, {
      principal: "local-desktop",
      localCapabilities: ["browserNativeV1",
        ...(bundled ? ["nativeDesktopV2"] : [])],
    }, undefined, { ...hello, writeMethods: [...hello.writeMethods, "manage.read", "desktop.command", "tasks.read"] });
    const caps = host.authority().capabilities;
    assert.equal(caps.canManageSurface, true);
    assert.equal(caps.canReadNativeTasks, true);
    assert.equal(caps.canManage, true);
    assert.equal(caps.canTerminal, bundled);
    assert.equal(caps.hostRestartRequired, false);
    assert.doesNotMatch(caps.diagnostic ?? "", /workbench source/i);
  }
});

test("an unresolved idle restart is observed without resending stop, then clears on attachable", async (t) => {
  let pending, stops = 0, probes = 0;
  const states = [];
  const { host } = await transport(t, {
    principal: "local-desktop", ownerKind: "standalone_or_nsh_owned", restartAvailable: true,
  }, {
    lifecycle: {
      async restartHostWhenIdle() { stops++; return "unconfirmed"; },
      async observeHostStop(generation) {
        assert.equal(generation, context.gatewayGeneration);
        return ["unsettled", "", "attachable"][probes++];
      },
    },
    stopClock: {
      setTimeout(fn) { pending = fn; return 1; },
      clearTimeout() { pending = undefined; },
    },
  });
  host.onHostStopState((state) => states.push(state));
  assert.equal(await host.restartHostWhenIdle(), "unconfirmed");
  for (let i = 0; i < 3; i++) {
    const next = pending;
    pending = undefined;
    await next();
    await Promise.resolve();
    if (i === 0) assert.equal(await host.restartHostWhenIdle(), "unconfirmed");
  }
  assert.deepEqual(states, ["unsettled", "attachable"]);
  assert.equal(stops, 1);
  assert.equal(pending, undefined);
});

test("desktop surface grants respect shutdown", async (t) => {
  for (const shutdownBlocked of [false, true]) {
    const { host } = await transport(t, {
      principal: "local-desktop", localCapabilities: ["nativeDesktopV2"], shutdownBlocked,
    }, { lifecycle: { async observeHostStop() { return "unsettled"; } } }, {
      ...hello,
      writeMethods: [...hello.writeMethods, "desktop.command"],
    });
    assert.equal(host.authority().capabilities.canManageSurface, !shutdownBlocked);
  }
});

test("a persisted catalog preserves availability without creating a live lease", async (t) => {
  const { host } = await transport(t, {}, undefined, {
    ...hello,
    negotiatedCapabilities: [...hello.negotiatedCapabilities, "persistedHistoryV1"],
    writeMethods: [...hello.writeMethods, "project.models"],
  });
  const { identity } = await host.openThread(context.projectId, "thread");
  const catalog = await host.composerModels(context.projectId, identity.serviceGeneration);
  assert.deepEqual(catalog.models.map(row => row.available), [true, false]);
  assert.equal(catalog.features, undefined);
  assert.equal(host.composerLive(identity), false);
  await assert.rejects(host.composerModels(context.projectId, "foreign"), /Catalog changed|Stale project/);
});

for (const method of ["plugins.importArchive", "worktree.project.add", "resources.command"]) {
  test(method + " settles only a confirmed rejection for the original command", async () => {
    const commandId = crypto.randomUUID();
    const calls = [];
    const gateway = nativeGateway("generation", [method, "native.receipt"], async (name, params) => {
      calls.push([name, params.commandId]);
      throw Object.assign(Error("COMMAND_FAILED"), { rpcError: true, code: "COMMAND_FAILED" });
    });
    await assert.rejects(gateway.write(method, {}, commandId), {
      commandId, rpcError: true, code: "COMMAND_FAILED", submissionUnknown: false,
    });
    assert.deepEqual(calls, [[method, commandId], ["native.receipt", commandId]]);
  });
}

test("native writes retain uncertainty on missing, foreign or inconclusive receipts", async () => {
  const method = "resources.command";
  const commandId = crypto.randomUUID();
  for (const failure of [null, { code: "TIMEOUT" }, { code: "COMMAND_FAILED", submissionUnknown: true },
    { code: "COMMAND_FAILED", commandId: crypto.randomUUID() }]) {
    const gateway = nativeGateway("generation", [method, "native.receipt"], async (name) => {
      if (name === method) throw Object.assign(Error("COMMAND_FAILED"), { rpcError: true, code: "COMMAND_FAILED" });
      if (!failure) return null;
      throw Object.assign(Error(failure.code), { rpcError: true, ...failure });
    });
    await assert.rejects(gateway.write(method, {}, commandId), { commandId, submissionUnknown: true });
  }
});

test("manual native receipt checks preserve uncertain outcomes and settle business errors", async (t) => {
  let failure;
  const { host } = await transport(t, { principal: "local-desktop", nativeParent: "parent" },
    undefined, { ...hello, methods: [...hello.methods, "native.receipt"] },
    frame => frame.method === "native.receipt" && failure);
  const check = () => host.readNativeReceipt(crypto.randomUUID(), "resources.command", hello.connectionId);
  for (failure of [{ code: "TIMEOUT" }, { code: "COMMAND_FAILED", submissionUnknown: true }])
    assert.equal((await check()).status, "stillUnknown");
  failure = { code: "TARGET_CHANGED" };
  assert.equal((await check()).status, "rejected");
});

test("Unix settings preserve request identity on definite errors and keep transport loss unknown", async (t) => {
  const { host } = await transport(t, { principal: "local-desktop" });
  const requestId = crypto.randomUUID();
  const write = () => host.localSettings("subscription.command", { requestId }, hello.connectionId);
  for (const code of ["INVALID_PARAMS", "FORBIDDEN", "generationMismatch"]) {
    SessionBridge.failure = code;
    await assert.rejects(write(), { rpcError: true, code, submissionUnknown: false, commandId: requestId });
  }
  SessionBridge.failure = "Host response unavailable";
  await assert.rejects(write(), e => e.submissionUnknown !== false);
});

function terminalFixture(stallWrite = false, failure) {
  const sockets = [];
  const parent = {
    hostId: "host", generation: "gen", websocketUrl: "ws://fixture", current: () => true,
    async localCall(method, key) {
      return method === "web.ticket" ? { ...parent, ticket: "ticket", origin: "areal-nsh://app" }
        : { ...key, cleanupConfirmed: true };
    },
  };
  const started = Promise.withResolvers();
  const terminal = terminalWindow("project", parent, async () => {
    let frame;
    const socket = {
      closed: false,
      async close() { this.closed = true; },
      async write(raw) { frame = JSON.parse(raw); },
      async read() {
        const { id, method, commandId } = frame;
        if (method === "manage.read" || (stallWrite && method === "manage.command")) {
          started.resolve();
          return new Promise(() => {});
        }
        if (method === "manage.command" && failure) return JSON.stringify({ id, version: 1, error: failure });
        const result = method === "hello"
          ? { ...parent, scopes: ["manage"], writeMethods: sockets.length === 1 ? [] : ["manage.command"] }
          : { commandId, admissionState: "accepted", submissionUnknown: false, receipt: { ok: true } };
        return JSON.stringify({ id, version: 1, result });
      },
    };
    sockets.push(socket);
    return socket;
  });
  return { terminal, sockets, started: started.promise, params: { projectId: "project", guiOwned: true, requestId: crypto.randomUUID() } };
}

test("unknown terminal start retries only the original window settlement before closed history", async () => {
  const target = { projectId: "project", threadId: "t" };
  const windows = [], settlements = [], starts = [], lookups = [];
  let pending = null, released = false, closed = false;
  const store = {
    async getItem() { return pending; },
    async setItem(_, id) { pending = id; },
    async removeItem() { pending = null; },
  };
  const host = {
    connectionIdentity: () => ({ connectionId: "parent" }),
    authority: () => ({ nativeDesktop: true }),
    workbenchRead: assert.fail, workbenchWrite: assert.fail,
    openTerminalWindow(project) {
      const owner = windows.length === 0;
      const parent = {
        hostId: "host", generation: "gen", websocketUrl: "ws://fixture", current: () => true,
        async localCall(method, key) {
          if (method === "web.ticket") return { ...parent, ticket: "ticket", origin: "areal-nsh://app" };
          assert.equal(method, "terminals.settle");
          if (owner) {
            settlements.push({ ...key });
            released = settlements.length === 2;
          }
          return { ...key, cleanupConfirmed: !owner || released };
        },
      };
      const window = terminalWindow(project, parent, async () => {
        let frame;
        return {
          async close() {},
          async write(raw) { frame = JSON.parse(raw); },
          async read() {
            const { id, method, params } = frame;
            const reply = payload => JSON.stringify({ id, version: 1, ...payload });
            if (method === "hello")
              return reply({ result: { ...parent, scopes: ["manage"], writeMethods: ["manage.command"] } });
            if (method === "manage.command") {
              starts.push(params.requestId);
              return reply({ error: { code: "SUBMISSION_UNKNOWN", submissionUnknown: true } });
            }
            lookups.push(params);
            if (!owner && !released) return reply({ error: { code: "FORBIDDEN" } });
            return reply({ result: { confirmed: true, result: { closed } } });
          },
        };
      });
      windows.push(window);
      return window;
    },
  };
  const connect = () => windowChannel(host, undefined, () => {});
  const session = new Session(store, "owner", target, connect, () => {}, () => {});
  await assert.rejects(session.start(), { code: "SUBMISSION_UNKNOWN" });
  const requestId = session.requestId;
  await session.stop();
  assert.equal(settlements.length, 1);
  await assert.rejects(windows[0].reconnect(), /Closed/);
  const foreign = connect();
  const params = { ...target, requestId };
  await assert.rejects(foreign.call("processSubmission", JSON.stringify(params)), { code: "FORBIDDEN" });
  await assert.rejects(foreign.call("processStart", JSON.stringify(params)), /Read-only/);
  await foreign.close();
  const check = () => reconcile(store, "owner", target, connect);
  assert.equal(await check(), false);
  assert.deepEqual(settlements, [settlements[0], settlements[0]]);
  assert.equal(pending, requestId);
  closed = true;
  assert.equal(await check(), true);
  assert.equal(pending, null);
  assert.deepEqual(starts, [requestId]);
  assert.equal(lookups.length, 3);
  for (const lookup of lookups)
    assert.deepEqual(lookup, { ...params, guiOwned: true, operation: "processSubmission" });
});

test("lost settlement blocks foreign reads until sealing or parent loss, then requires closed proof", async () => {
  for (const sealed of [true, false]) {
    let connectionId = "original", reads = 0, attempts = 0, pending = null;
    const store = {
      async getItem() { return pending; },
      async setItem(_, id) { pending = id; },
      async removeItem() { pending = null; },
    };
    const host = {
      connectionIdentity: () => ({ connectionId }),
      authority: () => ({ nativeDesktop: true }),
      workbenchRead: assert.fail, workbenchWrite: assert.fail,
      openTerminalWindow() {
        if (attempts === 0) return {
          async write() { throw Error("Lost start"); },
          async settle() {
            if (++attempts <= 2) throw Error("Lost settlement");
            throw Error("FORBIDDEN");
          },
        };
        return {
          async read(params) {
            assert.equal(params.requestId, pending);
            return { confirmed: ++reads > 1, result: { closed: true } };
          },
          async settle() {},
        };
      },
    };
    const connect = () => windowChannel(host, undefined, () => {});
    const target = { projectId: "p", threadId: "t" };
    const session = new Session(store, "lost", target, connect, () => {}, () => {});
    await assert.rejects(session.start(), { code: "SUBMISSION_UNKNOWN" });
    await session.stop();
    const check = () => reconcile(store, "lost", target, connect);
    await assert.rejects(check(), /Lost settlement/);
    assert.equal(reads, 0);
    if (!sealed) connectionId = "replacement";
    assert.equal(await check(), false);
    assert.equal(attempts, sealed ? 3 : 2);
    assert.equal(pending, session.requestId);
    assert.equal(await check(), true);
    assert.equal(pending, null);
  }
});

test("terminal exchange gives Host more than 20 seconds to ensure the project", async t => {
  const timer = t.mock.method(globalThis, "setTimeout");
  const { terminal, params } = terminalFixture();
  await assert.rejects(terminal.write(params), /denied/);
  await terminal.write({ ...params, operation: "processStart" });
  assert.ok(timer.mock.calls.at(-1).arguments[1] > 20_000);
  await terminal.settle();
});

test("terminal forwards settled service rejections and preserves uncertain starts", async () => {
  for (const failure of [{ code: "RESOURCE_UNAVAILABLE" }, { code: "COMMAND_FAILED", submissionUnknown: true },
    { code: "COMMAND_FAILED", commandId: crypto.randomUUID(), submissionUnknown: false }]) {
    const { terminal, params } = terminalFixture(false, failure);
    await assert.rejects(terminal.write(params), /denied/);
    await assert.rejects(terminal.write({ ...params, operation: "processStart" }), e =>
      e.code === failure.code && (e.submissionUnknown === false) === (failure.code === "RESOURCE_UNAVAILABLE"));
    await terminal.settle();
  }
});

test("workbenchWrite classifies settled RESOURCE_UNAVAILABLE without submissionUnknown as definite rejection", async t => {
  const ticket = { principal: "local-desktop", localCapabilities: ["nativeDesktopV2"] };
  const handshake = { ...hello, writeMethods: [...hello.writeMethods, "manage.read"] };
  const { host } = await transport(t, ticket, undefined, handshake,
    frame => frame.method === "manage.command" && { code: "RESOURCE_UNAVAILABLE", commandId: frame.commandId });
  let pending = null;
  const store = {
    async getItem() { return pending; },
    async setItem(_, id) { pending = id; },
    async removeItem() { pending = null; },
  };
  const session = new Session(store, "terminal", { projectId: "project", threadId: "t" },
    () => windowChannel(host), () => {}, () => {});
  t.after(() => session.stop());
  await assert.rejects(session.start(), { code: "RESOURCE_UNAVAILABLE" });
  assert.equal(pending, null);
});

test("lost native processStart response preserves SUBMISSION_UNKNOWN, stored UUID, and settlementPending across failed recovery reads and rebinds", async () => {
  for (const mode of ["readUnavailable", "rebindDenied"]) {
    const target = { projectId: "project", threadId: "t" };
    const starts = [], settlements = [];
    let pending = null;
    let endedArgs = null;
    let socketIndex = 0;
    const store = {
      async getItem() { return pending; },
      async setItem(_, id) { pending = id; },
      async removeItem() { pending = null; },
    };
    const host = {
      connectionIdentity: () => ({ connectionId: "parent" }),
      authority: () => ({ nativeDesktop: true }),
      workbenchRead: assert.fail,
      workbenchWrite: assert.fail,
      openTerminalWindow(project) {
        const parent = {
          hostId: "host",
          generation: "gen",
          websocketUrl: "ws://fixture",
          current: () => true,
          async localCall(method, key) {
            if (method === "web.ticket")
              return { ...parent, ticket: "ticket", origin: "areal-nsh://app" };
            assert.equal(method, "terminals.settle");
            settlements.push({ ...key });
            return { ...key, cleanupConfirmed: false };
          },
        };
        return terminalWindow(project, parent, async () => {
          const idx = ++socketIndex;
          let frame;
          return {
            async close() {},
            async write(raw) {
              frame = JSON.parse(raw);
              if (frame.method === "manage.command" && frame.params?.operation === "processStart") {
                starts.push(frame.commandId);
              }
            },
            async read() {
              const { id, method } = frame;
              const reply = payload => JSON.stringify({ id, version: 1, ...payload });
              if (method === "hello") {
                const writeMethods = mode === "rebindDenied" && idx > 1 ? [] : ["manage.command"];
                return reply({ result: { ...parent, scopes: ["manage"], writeMethods } });
              }
              if (method === "manage.command") {
                // Lost response after socket.write completed.
                return null;
              }
              if (method === "manage.read") {
                return reply({ error: { code: "RESOURCE_UNAVAILABLE" } });
              }
              throw Error("Unexpected method: " + method);
            },
          };
        });
      },
    };
    const connect = () => windowChannel(host, undefined, () => {});
    const session = new Session(
      store,
      "lost-recovery-" + mode,
      target,
      connect,
      () => {},
      (terminated, settlementPending) => {
        endedArgs = { terminated, settlementPending };
      },
    );
    await assert.rejects(session.start(), { code: "SUBMISSION_UNKNOWN" });
    assert.equal(starts.length, 1);
    assert.equal(pending, session.requestId);
    await session.stop();
    assert.equal(settlements.length, 1);
    assert.equal(pending, session.requestId);
    assert.deepEqual(endedArgs, { terminated: undefined, settlementPending: true });
    // Retryable settlement capability must survive on the owner key.
    await assert.rejects(reconcile(store, "lost-recovery-" + mode, target, connect), /unconfirmed/);
    assert.equal(settlements.length, 2);
    assert.equal(pending, session.requestId);
  }
});

for (const native of [false, true]) {
  test(`terminal profile denial and unknown start via ${native ? "nativeDesktop" : "workbenchWrite"}`, async t => {
    for (const submissionUnknown of [true, false]) {
      const failure = { code: "COMMAND_FAILED", reason: "connectionProcessesDisabled", submissionUnknown };
      const ticket = {
        principal: "local-desktop", localCapabilities: ["nativeDesktopV2"], ...(native && { nativeParent: "parent" }),
      };
      const handshake = { ...hello, writeMethods: [...hello.writeMethods, "manage.read"] };
      const { host, frames } = await transport(t, ticket, undefined, handshake,
        frame => frame.method === "manage.command" && { ...failure, commandId: frame.commandId });
      assert.equal(host.authority().capabilities.canTerminal, true);
      assert.equal(host.authority().nativeDesktop, native);
      if (native) {
        const { terminal, params } = terminalFixture(false, failure);
        await assert.rejects(terminal.write(params), /denied/);
        t.mock.method(host, "openTerminalWindow", () => terminal);
      }
      let pending = null;
      const store = {
        async getItem() { return pending; },
        async setItem(_, id) { pending = id; },
        async removeItem() { pending = null; },
      };
      const session = new Session(store, "terminal", { projectId: "project", threadId: "t" },
        () => windowChannel(host), () => {}, () => {});
      t.after(() => session.stop());
      await assert.rejects(session.start(), submissionUnknown
        ? { code: "SUBMISSION_UNKNOWN" }
        : { code: "COMMAND_FAILED", hostSubcode: "CONNECTION_PROCESSES_DISABLED",
            message: /This conversation’s profile does not allow terminal sessions[.]/ });
      assert.equal(pending, submissionUnknown ? session.requestId : null);
      assert.equal(frames.length, native ? 0 : 1);
    }
  });
}

test("terminal profile denial has a Chinese diagnosis", () => {
  assert.equal(localizedStatus("This conversation’s profile does not allow terminal sessions.", "zh-CN"),
    "当前会话的配置不允许启动终端。");
});

test("failed terminal ticket cannot leave a never-dispatched process waiting for cleanup", async () => {
  const terminal = terminalWindow("project", {
    current: () => true,
    async localCall() { throw Error("Host response unavailable"); },
  }, () => assert.fail("no socket before a ticket"));
  await assert.rejects(terminal.write({
    projectId: "project", guiOwned: true, requestId: crypto.randomUUID(), operation: "processStart",
  }), error => error.notDispatched === true);
  await terminal.settle();
});

test("terminal discards denied hello and settle interrupts a stalled output read", async () => {
  const { terminal, sockets, started, params } = terminalFixture();
  await assert.rejects(terminal.write(params), /denied/);
  assert.equal(sockets[0].closed, true);
  assert.deepEqual(await terminal.write(params), { ok: true });
  assert.equal(sockets.length, 2);
  const reading = assert.rejects(terminal.read(params));
  await started;
  const proof = await terminal.settle();
  await reading;
  assert.equal(proof.cleanupConfirmed, true);
  assert.equal(sockets[1].closed, true);
  assert.equal(sockets.length, 2);
});

test("settlement cannot turn a dispatched process start into a pre-dispatch failure", async () => {
  const { terminal, sockets, started, params } = terminalFixture(true);
  await assert.rejects(terminal.write(params), /denied/);
  const writing = assert.rejects(terminal.write({ ...params, operation: "processStart" }),
    error => error.notDispatched !== true);
  await started;
  await terminal.settle();
  await writing;
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].closed, true);
});

test("native Settings routes projectless and stopped runtime calls to the same Host control connection", async t => {
  const writes = ["install", "import", "cancel", "prune"].map(op => "browser.runtime." + op);
  const local = [];
  const { host } = await transport(t, {
    principal: "local-desktop", nativeParent: "parent", localCapabilities: ["nativeDesktopV2", "browserRuntimeV1"],
  }, {
    async settingsLocalCall(target, method, params) {
      local.push({ target, method, params });
      return { phase: "ready" };
    },
  }, {
    ...hello, methods: [...hello.methods, "browser.runtime.status"],
    writeMethods: [...hello.writeMethods, "desktop.command", ...writes],
  });
  const target = { ...host.connectionIdentity(), hostId: "host", sourceId: "local" };
  for (const method of ["browser.runtime.status", ...writes]) {
    const commandId = writes.includes(method) ? crypto.randomUUID() : undefined;
    const params = commandId ? { userIntent: true } : {};
    const call = { method, params, commandId };
    const owner = commandId ? { ...target, projectId: "stopped" } : target;
    await host.settingsRequest(owner, call);
    assert.deepEqual(local.at(-1), { target: owner, method, params: {
      ...params, expectedGeneration: target.generation, ...(commandId && { commandId }),
    } });
  }
  await assert.rejects(host.settingsRequest(target, { method: "browser.profile.query", params: { op: "status" } }));
  await assert.rejects(host.settingsRequest({ ...target, generation: "old" },
    { method: "browser.runtime.status", params: {} }));
  assert.equal(local.length, 5);
});

test("blocked project activation reports the workspace error without returning Host payloads", async t => {
  let capabilities;
  const { host } = await transport(t, {}, undefined, {
    ...hello, writeMethods: [...hello.writeMethods, "project.activate"],
  }, frame => {
    if (frame.method === "hello") capabilities = frame.params.capabilities;
  }, { projectId: "p", state: "blocked", error: { code: "workspaceMissing", message: "private path" } });
  await assert.rejects(host.activateProject("p"), error =>
    error.code === "WORKSPACE_MISSING" && !error.message.includes("private path"));
  assert.ok(capabilities.includes("activationErrorV1"));
});

test("rename requires a workbench owner and sends the schema-defined library request", async (t) => {
  const { host, frames } = await transport(t);
  const row = { target: { projectId: "p", threadId: "t" }, summary: { id: "t" }, title: "Old", key: "owner:t" };
  const project = { projectId: "p", serviceGeneration: "service" };
  const group = { project, rows: [row] };
  const queue = commands(host, () => [group], () => {}, () => {});
  const change = { row, operation: "renameThread", title: " New " };
  await queue.run(group, change);
  assert.equal(frames.length, 0);
  project.alias = { sourceId: "source", projectId: "owner" };
  await queue.run(group, change);
  assert.equal(frames.length, 1);
  checkFrame(frames[0], "library.command");
  assert.equal(frames[0].context, undefined);
  assert.deepEqual(frames[0].params, {
    sourceId: "source", projectId: "owner", threadId: "t", operation: "renameThread", title: "New",
  });
});

const deferredHello = {
  ...hello,
  writeMethods: [...hello.writeMethods, "session.sendDeferred", "command.cancel"],
  negotiatedCapabilities: [...hello.negotiatedCapabilities, "deferredSendV1"],
};
const original = "11111111-1111-4111-8111-111111111111";
const target = { threadId: "thread", executionProjectId: "checkout" };
const stored = {
  ...target,
  commandId: original,
  preparationPhase: "stored",
  receiptSequence: 1,
  storedAtMs: 42,
};
const message = {
  ...target,
  text: "one",
  draftRevision: 2,
  expectedConfigRevision: 0,
  options: { permissionPreset: "ask" },
};

test("deferred hello requires writable negotiation and both new methods", async (t) => {
  for (const h of [
    hello,
    { ...deferredHello, scopes: ["observe"] },
    { ...deferredHello, negotiatedCapabilities: hello.negotiatedCapabilities },
    ...["command.cancel", "session.sendDeferred", "command.read"].map((m) => ({
      ...deferredHello,
      writeMethods: deferredHello.writeMethods.filter((v) => v !== m),
    })),
    deferredHello,
  ]) {
    let offered;
    const { host } = await transport(t, {}, undefined, h, undefined, undefined, (frame) => {
      if (frame.method === "hello") offered = frame.params.capabilities;
    });
    assert.ok(offered.includes("deferredSendV1"));
    assert.equal(Boolean(host.deferred()), h === deferredHello);
  }
});

test("deferred requests and updates use the original identity and logical project, including notFound", async (t) => {
  const requests = [];
  let result = stored;
  const { host, push } = await transport(
    t,
    {},
    undefined,
    deferredHello,
    undefined,
    undefined,
    (frame) => {
      if (["command.read", "command.cancel", "session.sendDeferred"].includes(frame.method)) {
        requests.push(frame);
        return result;
      }
    },
  );
  const commands = host.deferred();
  const updates = [];
  const off = commands.watch(original, target, (r) => updates.push(r));
  assert.deepEqual(await commands.send("parent", original, message), stored);
  for (const receipt of [
    { ...stored, receiptSequence: -1 },
    { ...stored, threadId: "foreign" },
    { ...stored, extra: true },
    stored,
  ]) {
    push({ version: 1, method: "command.updated", params: { event: "command.updated", receipt } });
    await new Promise((resolve) => setImmediate(resolve));
  }
  off();
  assert.deepEqual(updates, [stored]);
  for (const branch of [
    stored,
    ...["notFound", "unknown"].map((admissionState) => ({
      commandId: original,
      admissionState,
      submissionUnknown: true,
    })),
  ]) {
    result = branch;
    assert.deepEqual(await commands.read("parent", original, target), branch);
  }
  result = { commandId: original, outcome: "cancelRequested", receiptSequence: 2 };
  assert.deepEqual(await commands.cancel("parent", original, target), result);
  assert.deepEqual(
    requests.map((f) => f.method),
    ["session.sendDeferred", "command.read", "command.read", "command.read", "command.cancel"],
  );
  for (const { version, ...req } of requests) {
    assert.equal(version, 1);
    const validate = ajv.compile({
      $defs: protocol.$defs,
      $ref: protocol["x-current"].remote.methods[req.method].request,
    });
    assert.ok(validate(req), ajv.errorsText(validate.errors));
    assert.equal(req.context.projectId, "parent");
    if (req.method === "command.read") {
      assert.equal(req.commandId, undefined);
      assert.deepEqual(req.params, { commandId: original });
    } else assert.equal(req.commandId, original);
  }
  assert.deepEqual(requests[0].params, message);
  assert.deepEqual(requests.at(-1).params, target);
});

test("invalid deferred payloads never write, malformed replies never settle, sync socket failures are definite", async (t) => {
  let result,
    writes = 0;
  const { host } = await transport(t, {}, undefined, deferredHello, undefined, undefined, (f) => {
    if (["command.read", "command.cancel", "session.sendDeferred"].includes(f.method)) {
      writes++;
      return result;
    }
  });
  const c = host.deferred();
  for (const bad of [
    { ...message, expectedConfigRevision: undefined },
    { ...message, text: "你".repeat(22000) },
    { ...message, extra: true },
    { ...message, attachments: [{ type: "file", url: "file:///tmp/a" }] },
    { ...message, parameters: { reasoningEffort: "other" } },
  ])
    await assert.rejects(c.send("parent", original, bad), { submissionUnknown: false });
  assert.equal(writes, 0);
  for (const bad of [
    { ...stored, executionProjectId: "foreign" },
    { ...stored, preparationPhase: "accepted", turnId: "t", queueItemId: "q" },
    {
      ...stored,
      preparationPhase: "rejected",
      error: { code: "BAD", message: "bad", extra: true },
    },
    { ...stored, storedAtMs: 1.5 },
    { commandId: original, admissionState: "notFound", submissionUnknown: 1 },
    {
      commandId: original,
      admissionState: "notFound",
      submissionUnknown: false,
      target: { projectId: "foreign" },
    },
    {
      commandId: original,
      admissionState: "unknown",
      submissionUnknown: true,
      receipt: { accepted: "yes" },
    },
    {
      commandId: original,
      admissionState: "unknown",
      submissionUnknown: true,
      sessionCapabilities: {},
    },
    { commandId: original, admissionState: "unknown", submissionUnknown: true, extra: true },
  ]) {
    result = bad;
    await assert.rejects(c.read("parent", original, target));
  }
  result = { commandId: original, outcome: "cancelled", receiptSequence: -1 };
  await assert.rejects(c.cancel("parent", original, target));
  const broken = await transport(t, {}, { failWrite: true }, deferredHello);
  await assert.rejects(broken.host.deferred().send("parent", original, message), {
    submissionUnknown: false,
  });
  host.close();
  await assert.rejects(c.send("parent", original, message), { submissionUnknown: false });
});

test("plain catalog-only sends omit the revision, configuration overrides require one", async (t) => {
  const { host } = await transport(
    t,
    {},
    undefined,
    deferredHello,
    undefined,
    undefined,
    (frame) => {
      if (frame.method === "session.sendDeferred") {
        assert.equal("expectedConfigRevision" in frame.params, false);
        return stored;
      }
    },
  );
  const params = { ...target, text: "hello", draftRevision: 4 };
  for (const change of [
    { options: { permissionPreset: "ask" } },
    { model: { providerId: "p", modelId: "m" } },
    { parameters: { reasoningEffort: "high" } },
  ])
    await assert.rejects(host.deferred().send("parent", original, { ...params, ...change }), {
      submissionUnknown: false,
    });
  assert.deepEqual(await host.deferred().send("parent", original, params), stored);
});

test("restored worktree ledger reads the logical project and handles deferred phases before native admission parsing", async (t) => {
  const contexts = [];
  let value = { ...stored, executionProjectId: context.projectId };
  const { host } = await transport(
    t,
    {},
    undefined,
    deferredHello,
    undefined,
    undefined,
    (frame) => {
      if (frame.method === "shell.subscribe")
        return {
          ...connection,
          subscriptionId: "shell",
          snapshot: { projects: [{ ...context, logicalProjectId: "parent" }] },
        };
      if (frame.method === "command.read") {
        contexts.push(frame.context);
        return value;
      }
    },
  );
  await host.openThread(context.projectId, "thread", context.serviceGeneration);
  const read = () => host.checkCommandReceipt(original, context.projectId, "thread");
  assert.deepEqual(await read(), { outcome: "stillUnknown" });
  value = { ...value, preparationPhase: "accepted", turnId: "turn" };
  assert.deepEqual(await read(), { outcome: "accepted", turnId: "turn" });
  value = { ...value, threadId: "other" };
  assert.deepEqual(await read(), { outcome: "stillUnknown" });
  assert.deepEqual(contexts, Array(3).fill({ projectId: "parent" }));
});

test("persisted selection reconciles a worktree ledger without requiring activation", async (t) => {
  const reads = [];
  const handshake = {
    ...deferredHello,
    negotiatedCapabilities: [...deferredHello.negotiatedCapabilities, "persistedHistoryV1"],
  };
  const { host } = await transport(t, {}, undefined, handshake, undefined, undefined, (frame) => {
    if (frame.method === "shell.subscribe")
      return {
        ...connection,
        subscriptionId: "shell",
        snapshot: { projects: [{ projectId: context.projectId, logicalProjectId: "parent" }] },
      };
    if (frame.method === "session.open") {
      assert.equal(frame.params.mode, "auto");
      assert.equal("serviceGeneration" in frame.context, false);
    }
    if (frame.method === "command.read") {
      reads.push([frame.context.projectId, frame.params.commandId]);
      return {
        ...stored,
        executionProjectId: context.projectId,
        preparationPhase: "accepted",
        turnId: "t",
      };
    }
  });
  const opened = await host.openThread(context.projectId, "thread");
  assert.equal(opened.access.kind, "persisted");
  assert.deepEqual(await host.checkCommandReceipt(original, context.projectId, "another"), {
    outcome: "stillUnknown",
  });
  assert.deepEqual(await host.checkCommandReceipt(original, context.projectId, "thread"), {
    outcome: "accepted",
    turnId: "t",
  });
  assert.deepEqual(reads, [["parent", original]]);
});

test("an unnegotiated connection cannot treat a deferred phase as admission", async (t) => {
  const { host } = await transport(t, {}, undefined, hello, undefined, undefined, (frame) => {
    if (frame.method === "command.read")
      return {
        ...stored,
        executionProjectId: context.projectId,
        preparationPhase: "accepted",
        turnId: "unexpected",
      };
  });
  await host.openThread(context.projectId, "thread");
  assert.deepEqual(await host.checkCommandReceipt(original, context.projectId, "thread"), {
    outcome: "stillUnknown",
  });
});

test("a throwing command observer cannot suppress a sibling or report a bad wire frame", async (t) => {
  const notices = [],
    updates = [];
  const { host, push } = await transport(
    t,
    {},
    { onNotice: (notice) => notices.push(notice) },
    deferredHello,
  );
  const commands = host.deferred();
  const first = commands.watch(original, target, () => {
    throw Error("observer failed");
  });
  const second = commands.watch(original, target, (r) => updates.push(r));
  push({
    version: 1,
    method: "command.updated",
    params: { event: "command.updated", receipt: stored },
  });
  await new Promise((resolve) => setImmediate(resolve));
  first();
  second();
  assert.deepEqual(updates, [stored]);
  assert.equal(notices.includes("Invalid command update"), false);
});

test("cold catalogs expose permission capabilities only with a service generation", async (t) => {
  const features = { permissionPresets: true, permissionFullAccess: true };
  const handshake = {
    ...deferredHello,
    writeMethods: [...deferredHello.writeMethods, "project.models"],
  };
  let live = false;
  const { host } = await transport(t, {}, undefined, handshake, undefined, undefined, (frame) => {
    if (frame.method === "project.models")
      return {
        projectId: context.projectId,
        gatewayGeneration: context.gatewayGeneration,
        ...(live && { serviceGeneration: context.serviceGeneration }),
        models: [],
        features,
      };
  });
  assert.equal((await host.composerModels(context.projectId, "")).features, undefined);
  live = true;
  assert.deepEqual((await host.composerModels(context.projectId, "")).features, features);
});

test("Swarm checks every serialized task request, response and push against the loopback schema",async t=>{
  const {checkSwarmFrame}=await import("./swarm-wire.mjs");
  const {methods,events}=protocol["x-current"].loopback;
  const all=Object.keys(methods).filter(m=>m.startsWith("swarm."));
  const controls=all.filter(m=>methods[m]["x-lane"]!=="mutation");
  const writes=all.filter(m=>!controls.includes(m));
  assert.equal(controls.length,5);assert.equal(writes.length,7);
  const handshake={...hello,methods:[...hello.methods,...controls],writeMethods:[...hello.writeMethods,...writes],negotiatedCapabilities:[...hello.negotiatedCapabilities,"swarmV1"]};
  const sample=ref=>protocol.$defs[ref.split("/").at(-1)].examples[0];
  const frames=[];
  const {host,push}=await transport(t,{},undefined,handshake,undefined,undefined,frame=>{
    if(frame.method==="hello")assert(frame.params.capabilities.includes("swarmV1"));
    if(!all.includes(frame.method))return;
    frames.push(frame);
    return sample(methods[frame.method].result);
  });
  const api=host.swarm();
  for(const method of all){
    const result=await api.call(method,sample(methods[method].request).params);
    const frame=frames.at(-1);
    checkSwarmFrame(frame);
    assert.throws(()=>checkSwarmFrame({...frame,commandId:"invalid"}));
    checkSwarmFrame({version:1,id:frame.id,result},method);
  }
  const received=[];
  api.listen(e=>received.push(e.event));
  for(const [method,ref] of Object.entries(events).filter(([name])=>name.startsWith("swarm."))){
    const frame=sample(ref);
    checkSwarmFrame(frame);
    push({...frame,method:"swarm.foreign"});await new Promise(setImmediate);
    push(frame);await new Promise(setImmediate);
    assert.equal(received.at(-1),method);
  }
  assert.equal(received.length,3);
  const reader=await transport(t,{},undefined,{...handshake,writeMethods:hello.writeMethods});
  assert(reader.host.swarm().allows("swarm.subscribe"));
  await assert.rejects(reader.host.swarm().call("swarm.open",{}),{code:"FORBIDDEN"});
  assert.equal((await transport(t)).host.swarm(),undefined);
});

const desktopTicket = {
  principal: "local-desktop", ownerKind: "standalone_or_nsh_owned", restartAvailable: true,
  localCapabilities: ["nativeDesktopV2", "browserNativeV1"],
};
const desktopHello = {
  ...hello, writeMethods: [...hello.writeMethods, "desktop.command"],
};

for (const [reason, ticket, handshake] of [
  ["different digest from the same release", { executableVersion: "0.1.42", executableDigest: "host", packagedDigest: "bundle", restartRequired: true }, desktopHello],
  ["no Browser", { localCapabilities: ["nativeDesktopV2"] }, desktopHello],
  ["no management commands", {}, { ...desktopHello, writeMethods: desktopHello.writeMethods.filter(m => m !== "manage.command") }],
  ["no desktop command", {}, { ...desktopHello, writeMethods: hello.writeMethods }],
]) {
  test("usable chat stays quiet with " + reason, async t => {
    const { host } = await transport(t, { ...desktopTicket, ...ticket }, undefined, handshake);
    const caps = host.authority().capabilities;
    assert.ok(caps.canSend && caps.canCreate);
    assert.equal(caps.diagnostic, undefined);
    assert.equal(caps.hostRestartRequired, false);
  });
}

for (const method of ["session.send", "session.create", "command.read"]) {
  test("missing required chat method " + method + " needs an update", async t => {
    const { host } = await transport(t, desktopTicket, undefined, {
      ...desktopHello, writeMethods: desktopHello.writeMethods.filter(m => m !== method),
    });
    const caps = host.authority().capabilities;
    assert.equal(caps.hostRestartRequired, true);
    assert.match(caps.diagnostic, /when idle/);
    assert.ok(!caps.canSend || !caps.canCreate);
  });
}

test("only explicit standalone restart reaches ifIdle and returns the busy receipt", async t => {
  for (const ownerKind of ["external_desktop_owner", "managed_service", "standalone_or_nsh_owned"]) {
    const calls = [];
    const busy = JSON.stringify({ category: "activeWork", stopId: "requested" });
    const { host } = await transport(t, { ...desktopTicket, ownerKind }, {
      lifecycle: {
        async observeHostStop() { return "attachable"; },
        async restartHostWhenIdle(request, id, generation) {
          assert.ok(request);
          calls.push([id, generation]);
          return busy;
        },
      },
    }, { ...desktopHello, writeMethods: [] });
    assert.deepEqual(calls, []);
    const standalone = ownerKind === "standalone_or_nsh_owned";
    assert.equal(await host.restartHostWhenIdle(), standalone ? busy : "detached");
    assert.deepEqual(calls, standalone ? [[hello.hostId, hello.generation]] : []);
  }
});

for (const native of [false, true]) {
  test(`scoped workspace status and search enforce read ownership on the ${native ? "native" : "ordinary"} wire`, async t => {
    const method = native ? "workspace.command" : desktopMethod;
    const ticket = native ? { principal: "local-desktop", nativeParent: "parent", localCapabilities: ["nativeDesktopV2"] } : {};
    const handshake = { ...hello, methods: [...hello.methods, "workspace.command"],
      writeMethods: [...hello.writeMethods, desktopMethod] };
    const wire = [];
    const nonGit = { available: false, entries: [] };
    const matches = { entries: [{ path: "docs", dir: true }], truncated: false };
    let deny = false;
    let hold;
    const { host } = await transport(t, ticket, undefined, handshake, frame => {
      if (frame.method !== method) return;
      wire.push(frame);
      if (deny) return { code: "FORBIDDEN", submissionUnknown: false };
    }, undefined, frame => {
      if (frame.method !== method) return;
      const request = native ? frame.params : frame.params.request;
      return hold ?? (request.operation === "search" ? matches : nonGit);
    });
    const { projectId, serviceGeneration } = context;
    const threadId = "thread";
    const alias = { sourceId: "source", projectId: "alias" };
    const scope = { host, project: { projectId, serviceGeneration, alias }, target: { projectId, threadId } };
    await assert.rejects(readWorkspaceStatus(scope), /target changed/);
    await host.openThread(projectId, threadId);
    const query = "𠀀".repeat(256);
    assert.deepEqual(await readWorkspaceStatus(scope), nonGit);
    assert.deepEqual(await searchWorkspace(scope, " " + query + " "), matches);
    assert.deepEqual(wire.map(f => [f.method, f.params, f.commandId, f.context]),
      [{ operation: "status" }, { operation: "search", query }].map(fields => [method, native
        ? { projectId, threadId, ...fields, expectedGeneration: hello.generation }
        : { sourceId: alias.sourceId, command: "workspace", request: { projectId: alias.projectId, threadId, ...fields } },
      undefined, undefined]));
    const search = { operation: "search", query: "docs" };
    for (const fields of [
      { operation: "status", path: "" }, { operation: "status", query: "docs" },
      { operation: "status", projectId: 5 }, { operation: "status", showAll: true },
      { operation: "search" }, { ...search, query: 3 }, { ...search, query: " " },
      { ...search, query: query + "x" }, { ...search, path: "docs" }, { ...search, threadId: "other" },
      { ...search, commandId: "write" }, { operation: "gitStage" },
    ]) await assert.rejects(host.request(desktopMethod, workspace(scope, fields)), /target changed/);
    for (const stale of [{ projectId: "other" }, { threadId: "other" }, { serviceGeneration: "old" },
      { sourceId: undefined }, { sourceId: true }, { extra: true }, { serviceGeneration: "" }, { commandId: "id" }])
      await assert.rejects(host.request(desktopMethod, { ...workspace(scope, search), ...stale }));
    assert.equal(wire.length, 2);
    await host.request(desktopMethod, workspace(scope, { ...search, query: " " + query + " " }));
    assert.deepEqual(wire.at(-1).params, wire[1].params);
    deny = true;
    await assert.rejects(readWorkspaceStatus(scope), { code: "FORBIDDEN" });
    await assert.rejects(searchWorkspace(scope, "docs"), { code: "FORBIDDEN" });
    assert.equal(wire.length, 5);
    deny = false;
    // 同一线程重开也会更换订阅，原目标迟到的响应不能交给新目标。
    let release;
    hold = new Promise(resolve => { release = resolve; });
    const pending = searchWorkspace(scope, "docs");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(wire.length, 6);
    await host.openThread(projectId, threadId);
    release(matches);
    await assert.rejects(pending, /Session changed/);
  });
}

for (const failure of ["closed transport", "closed socket", "sync write failure"]) {
  test("session.create before dispatch is definite on " + failure, async t => {
    const { host, frames } = await transport(t, {}, {
      failCreate: failure === "sync write failure", closeCode: failure === "closed socket" ? 1006 : null,
    });
    if (failure === "closed transport") host.close();
    await assert.rejects(host.command("session.create", context), error => {
      assert.equal(error.submissionUnknown, false);
      assert.equal(error.notDispatched, true);
      assert.equal(error.clientCode, "DISCONNECTED");
      assert.equal(error.transportError, error.message);
      return true;
    });
    assert.deepEqual(frames, []);
  });
}

test("session.create allows Host refresh without extending ordinary writes", async t => {
  const { host } = await transport(t);
  const timer = t.mock.method(globalThis, "setTimeout");
  await host.command("session.create", context);
  await host.openThread(context.projectId, "thread");
  await host.command("turn.stop", { threadId: "thread", expectedTurnId: "a" });
  assert.deepEqual(timer.mock.calls.map(c => c.arguments[1]).filter(ms => ms >= 30000), [45000, 30000, 30000]);
});

test("a same-socket timeout retains creation and restores first and later input only on a confirmed reconnect miss", async () => {
  let connectionId = "first";
  let fail;
  const model = { providerId: "provider", modelId: "model" };
  const host = {
    authority: () => ({ hostId: "timeout", principal: "owner" }),
    connectionIdentity: () => ({ connectionId, generation: "gateway" }),
    command: () => new Promise((_, reject) => { fail = reject; }),
    readFrozenReceipt: async (_, commandId) => ({ commandId, admissionState: "notFound", submissionUnknown: true }),
  };
  const draft = new DraftComposer(host, context, "/root");
  draft.change({ text: "first", model, permission: "autoReview" });
  const sending = draft.submit({ ...context, features: { permissionPresets: true }, models: [{ ...model, available: true }] });
  draft.change({ text: "second" });
  fail(Object.assign(Error("timeout"), { clientCode: "TIMEOUT", submissionUnknown: true }));
  await assert.rejects(sending, /timeout/);
  await draft.check();
  assert.equal(draft.phase, "unknown");
  connectionId = "second";
  await draft.check();
  assert.equal(draft.phase, "editing");
  assert.equal(draft.editor.text, "first\n\nsecond");
  assert.equal(draft.submissions.pending, undefined);
});

test("the first accepted turn can be stopped before session.open, with a schema-valid pinned target", async t => {
  const { host, frames } = await transport(t, {}, undefined, hello, undefined, undefined, frame => {
    if (frame.method === "turn.stop") return {
      commandId: frame.commandId, method: frame.method, admissionState: "accepted",
      submissionUnknown: false, target: frame.params,
    };
  });
  const commandId = crypto.randomUUID();
  await host.interruptAccepted(context.projectId, "new", context.serviceGeneration, "original", commandId);
  assert.equal(frames.length, 1);
  checkFrame(frames[0], "turn.stop");
  assert.equal(frames[0].commandId, commandId);
  assert.deepEqual(frames[0].context, context);
  assert.deepEqual(frames[0].params, { threadId: "new", expectedTurnId: "original" });
});

test("resume scheduling sends a source-aware connect command and adopts only a ready project", async t => {
  const project = { projectId: "canonical", name: "App", alias: { sourceId: "source", projectId: "legacy" } };
  const writes = [];
  let suppressed = true;
  let observed = true;
  let response;
  const { host } = await transport(t, {}, undefined, {
    ...hello, writeMethods: [...hello.writeMethods, "desktop.command", "schedules.list"],
  }, undefined, undefined, frame => {
    if (frame.method === "desktop.command") {
      writes.push(frame.params);
      if (response.state === "ready" && response.projectId === project.projectId) suppressed = false;
      return response;
    }
    if (frame.method === "shell.subscribe") return {
      ...connection, subscriptionId: "shell", snapshot: {
        projects: [{ projectId: project.projectId, scheduleActivationSuppressed: suppressed }],
      },
    };
    if (frame.method === "schedules.list") return { tasks: [], warnings: [] };
  });
  await host.subscribeShell(frame => { observed = frame.snapshot.projects[0].scheduleActivationSuppressed; });
  const store = createSchedulesStore({
    host, getProjects: () => [{ id: project.projectId }], getNativeProject: id => id === project.projectId ? project : undefined,
  });
  t.after(() => store.dispose());
  for (response of [
    { projectId: "canonical", state: "pending", reason: "activationIncomplete" },
    { projectId: "canonical", state: "blocked", reason: "unavailable" },
    { projectId: "other", state: "ready" },
    { projectId: "canonical", state: "ready", serviceGeneration: "svc" },
  ]) {
    await store.resumeProjectScheduling(project.projectId);
    assert.deepEqual(writes.at(-1), {
      command: "connect", sourceId: "source", request: { projectId: "legacy", resumeScheduling: true },
    });
    assert.equal(Boolean(store.failure()), suppressed);
    assert.equal(observed, suppressed);
  }
  assert.equal(writes.length, 4);
  assert.equal(observed, false);
});

test("Host schedule run with a thread bypasses the Core taskRun resolver", async t => {
  const taskId = "88f50183-6096-4267-9376-9bed2897930f";
  const calls = [];
  const { host } = await transport(t, {}, undefined, {
    ...hello, writeMethods: [...hello.writeMethods, "manage.read", "schedules.read"],
  }, undefined, undefined, frame => {
    if (frame.method === "schedules.read") return {
      task: { taskId, projectId: "canonical", runs: [{ runId: "run-1", threadId: "run-thread" }] },
    };
    if (frame.method === "manage.read") {
      calls.push(frame.params);
      return {};
    }
  });
  const { task } = await host.schedules.call("schedules.read", { taskId });
  const opened = [];
  const input = {
    host, sourceProjectId: task.projectId, taskId, scheduleRun: task.runs[0],
    allocateNavEpoch: () => 5, getCurrentNavEpoch: () => 5, isDisposed: () => false,
    getLiveServiceGeneration: id => id === "canonical" ? "svc" : null,
    openResolvedThread: async target => { opened.push(target); return true; },
  };
  assert.equal((await resolveNativeTaskRunJump(input)).outcome, "navigated");
  assert.deepEqual(opened, [{
    projectId: "canonical", threadId: "run-thread", serviceGeneration: "svc", expectedNavEpoch: 5,
  }]);
  assert.equal((await resolveNativeTaskRunJump({ ...input, getLiveServiceGeneration: () => null })).outcome, "rejected_stale");
  assert.equal((await resolveNativeTaskRunJump({ ...input, getCurrentNavEpoch: () => 6 })).outcome, "rejected_stale");
  assert.equal(opened.length, 1);
  assert.deepEqual(calls, []);
  await resolveNativeTaskRunJump({ ...input, scheduleRun: { runId: "legacy-run", threadId: null } });
  assert.deepEqual(calls, [{ operation: "taskRun", projectId: "canonical", taskId, runId: "legacy-run" }]);
});

test("trajectory uses the workbench alias for manage queries and the canonical project for media", async t => {
  const uri = "areal://blob/" + "a".repeat(64);
  const alias = { sourceId: "gui", projectId: "saved-project" };
  const target = { projectId: "project", threadId: "thread" };
  const execution = { ...target, executionId: "child", workerThreadId: "worker" };
  const requests = [];
  const { host } = await transport(t, {}, undefined, {
    ...hello, writeMethods: [...hello.writeMethods, "manage.read", "desktop.command", "attachment.read"],
  }, undefined, undefined, frame => {
    if (frame.method === "shell.subscribe") return { ...connection, subscriptionId: "shell", snapshot: { projects: [{ ...context, alias }] } };
    if (frame.method === "hello") return;
    requests.push(frame);
    if (frame.method === "attachment.read") {
      const offset = frame.params.offset;
      return { ...context, ...target, uri, offset, totalBytes: 262145, mimeType: "text/plain",
        nextOffset: offset ? null : 262144, base64: Buffer.alloc(offset ? 1 : 262144, offset ? 66 : 65).toString("base64") };
    }
    return frame.method === "manage.read" ? { data: [] } : { bytes: [1, 2] };
  });
  const trace = { ...execution, operation: "executionTrace", cursor: "older" };
  const list = { projectId: "project", operation: "executions", parentThreadId: "thread", offset: 100, limit: 100 };
  const result = { ...execution, operation: "executionTraceResult", uri };
  await host.readExecutionTrace(trace);
  await host.readExecutions(list);
  assert.deepEqual(await host.readExecutionTraceResult(result), { bytes: [1, 2] });
  const media = await host.readMedia({ ...target, operation: "read", uri });
  assert.equal(media.bytes.length, 262145);
  assert.equal(media.bytes.at(-1), 66);
  assert.deepEqual(requests.map(f => f.method), ["manage.read", "manage.read", "desktop.command", "attachment.read", "attachment.read"]);
  const manage = params => ({ ...params, projectId: alias.projectId });
  assert.deepEqual(requests.map(f => f.params), [manage(trace), manage(list), { command: "manage", request: manage(result) },
    { threadId: "thread", uri, offset: 0 }, { threadId: "thread", uri, offset: 262144 }]);
  for (const { version, ...request } of requests) {
    assert.equal(version, 1);
    assert.equal(request.commandId, undefined);
    const validate = ajv.compile({ $defs: protocol.$defs, $ref: protocol["x-current"].remote.methods[request.method].request });
    assert.ok(validate(request), ajv.errorsText(validate.errors));
  }
  assert.deepEqual(requests.at(-1).context, context);
});

test("trajectory fences alias reads by canonical generation and rejects ambiguous shell aliases", async t => {
  const project = { ...context, alias: { sourceId: "gui", projectId: "saved-project" } };
  const requests = [];
  const pending = Promise.withResolvers();
  const { host, push } = await transport(t, {}, undefined, {
    ...hello, writeMethods: [...hello.writeMethods, "manage.read", "desktop.command"],
  }, undefined, undefined, frame => {
    if (frame.method === "shell.subscribe") return { ...connection, subscriptionId: "shell", snapshot: { projects: [project] } };
    if (frame.method === "hello") return;
    requests.push(frame);
    return pending.promise;
  });
  const update = async projects => {
    push({ version: 1, method: "shell.updated", params: { ...connection, subscriptionId: "shell", event: "shell.updated", delta: { projects } } });
    await new Promise(setImmediate);
  };
  const target = { projectId: context.projectId, threadId: "thread" };
  const late = host.readExecutionTrace(target);
  await new Promise(setImmediate);
  assert.equal(requests.length, 1);
  await update({ upsert: [{ ...project, serviceGeneration: "new-service" }] });
  pending.resolve({ data: [] });
  await assert.rejects(late, /RESYNC_REQUIRED/);
  await update({ upsert: [{ projectId: "other", alias: project.alias }] });
  await assert.rejects(host.readExecutionTrace(target), /RESYNC_REQUIRED/);
  await assert.rejects(host.readExecutionTraceResult({ ...target, executionId: "child" }), /RESYNC_REQUIRED/);
  assert.equal(requests.length, 1);
  await update({ remove: ["other"] });
  await host.readExecutionTrace(target);
  assert.equal(requests[1].params.projectId, project.alias.projectId);
});

test("trajectory does not convert failed reads into empty history", async t => {
  const { host } = await transport(t, {}, undefined, { ...hello, writeMethods: [...hello.writeMethods, "manage.read", "desktop.command"] },
    frame => ["manage.read", "desktop.command"].includes(frame.method) && { code: "RESYNC_REQUIRED" },
    undefined, frame => frame.method === "shell.subscribe"
      ? { ...connection, subscriptionId: "shell", snapshot: { projects: [context] } } : undefined);
  for (const method of ["readExecutionTrace", "readExecutions", "readExecutionTraceResult"]) {
    await assert.rejects(host[method]({ projectId: "project" }), e => e.code === "RESYNC_REQUIRED");
  }
  await assert.rejects(host.readMedia({ projectId: "project" }), /unavailable/);
});

test("persisted sessions allow target-scoped review.read without requiring a live lease", async (t) => {
  const reviewFrames = [];
  const handshake = {
    ...deferredHello,
    writeMethods: [...deferredHello.writeMethods, "review.read"],
    negotiatedCapabilities: [...deferredHello.negotiatedCapabilities, "persistedHistoryV1"],
  };
  const { host } = await transport(t, {}, undefined, handshake, undefined, undefined, (frame) => {
    if (frame.method === "review.read") {
      reviewFrames.push(frame);
      return {
        projectId: context.projectId,
        threadId: "thread",
        turnId: frame.params.turnId,
        serviceGeneration: frame.context.serviceGeneration,
        connectionId: connection.connectionId,
        gatewayGeneration: connection.gatewayGeneration,
        files: [{ path: "src/app.ts", additions: 3, deletions: 1 }],
      };
    }
  });
  const opened = await host.openThread(context.projectId, "thread");
  assert.equal(opened.access.kind, "persisted");
  const summary = await host.request("review.read", {
    projectId: context.projectId,
    threadId: "thread",
    turnId: "turn-1",
  });
  assert.equal(summary.files.length, 1);
  assert.equal(summary.files[0].path, "src/app.ts");
  assert.equal(reviewFrames.length, 1);
  await assert.rejects(
    host.request("review.read", {
      projectId: context.projectId,
      threadId: "other-thread",
      turnId: "turn-1",
    }),
    /Operation unavailable/,
  );
});

test("a newer packaged Host is advisory only on a restartable desktop", async t => {
  for (const [extra, available] of [[{}, true], [{ shutdownBlocked: true }, false],
    [{ ownerKind: "managed_service" }, false], [{ ownerKind: "external_desktop_owner" }, false]]) {
    const { host } = await transport(t, { ...desktopTicket, executableDigest: "old", packagedDigest: "new", ...extra }, {
      lifecycle: { async observeHostStop() { return "globalStopPending"; } },
    });
    const state = host.domainTransport.getConnectionState();
    assert.equal(state.hostDigestMismatch, true);
    assert.equal(state.hostUpdateAvailable, available);
    assert.equal(host.authority().capabilities.hostUpdateAvailable, available);
    if (available) assert.equal(host.authority().capabilities.canSend, true);
  }
});

test("Automations honors explicit domains and maps older domainsV1 list and watch errors to upgrade guidance", async t => {
  for (const advertised of [undefined, ["worktrees"], ["schedules"]]) {
    const requests = [];
    const { host } = await transport(t, { ...desktopTicket, nativeParent: "parent" }, undefined, {
      ...hello, negotiatedCapabilities: [...hello.negotiatedCapabilities, "domainsV1"], negotiatedDomains: advertised,
    }, frame => {
      if (frame.method.startsWith("domain.schedules.")) {
        requests.push(frame.method);
        return { code: "methodNotFound" };
      }
    });
    assert.deepEqual(host.domainTransport.getConnectionState().negotiatedDomains, advertised);
    const store = createSchedulesStore({ host, initialSelectedTaskId: "task", getProjects: () => [], getNativeProject: () => undefined });
    t.after(() => store.dispose());
    store.start();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(store.needsUpgrade(), true);
    assert.equal(store.loading(), false);
    assert.equal(store.detailLoading(), false);
    assert.doesNotMatch(store.failure(), /methodNotFound/);
    await store.refresh();
    assert.match(store.failure(), /Update.*Host/);
    assert.deepEqual(requests, advertised?.includes("schedules") === false ? [] : ["domain.schedules.hostWatch", "domain.schedules.hostOverview"]);
  }
});

test("standalone model, effort reset and tier changes serialize as revision-bound session controls", async t => {
  const { host, frames } = await transport(t, desktopTicket, undefined, hello, undefined, undefined, frame => {
    if (frame.method === "shell.subscribe") return { ...connection, subscriptionId: "shell", snapshot: { projects: [context] } };
    if (frame.method !== "session.control") return;
    const { threadId, operation, expectedRevision } = frame.params;
    return {
      commandId: frame.commandId, method: frame.method, target: { threadId, operation, expectedRevision },
      admissionState: "accepted", submissionUnknown: false, configRevision: expectedRevision + 1,
    };
  });
  const { identity } = await host.openThread(context.projectId, "thread");
  const composer = new Composer(host, identity);
  const model = { providerId: "provider", modelId: "m" };
  const option = { ...model, label: "M", available: true, efforts: ["high"], fast: true };
  let revision = 3;
  const selections = [undefined, { reasoningEffort: "high" }, { reasoningEffort: "default", serviceTier: "fast" }, { serviceTier: "default" }];
  for (const parameters of selections) {
    const result = await composer.model({ revision }, option, parameters?.reasoningEffort, parameters?.serviceTier);
    assert.equal(result.configRevision, revision + 1);
    revision = result.configRevision;
  }
  assert.deepEqual(frames.map(({ method, params }) => ({ method, params })), selections.map((parameters, i) => ({
    method: "session.control",
    params: { operation: "configure", threadId: "thread", expectedRevision: 3 + i, values: { model, ...(parameters && { parameters }) } },
  })));
});

async function openingComposer(t, socketWrite, onRead) {
  const { host, frames } = await transport(t, { principal: crypto.randomUUID() }, { socketWrite }, deferredHello, undefined, undefined, frame => {
    if (frame.method === "shell.subscribe") return { ...connection, subscriptionId: "shell", snapshot: { projects: [context] } };
    if (frame.method === "command.read") return onRead?.(frame.params.commandId);
    if (frame.method === "session.send") return acceptedSend(frame.commandId);
  });
  const { identity } = await host.openThread(context.projectId, "thread");
  const composer = new Composer(host, identity);
  const send = text => composer.send(1, { text, attachments: [], draftRevision: 0 },
    { turnId: "first", mode: "queue" }, "local-" + text);
  return { host, frames, composer, send };
}

function acceptedSend(commandId) {
  return { method: "session.send", commandId, target: { threadId: "thread", expectedConfigRevision: 1 },
    admissionState: "accepted", submissionUnknown: false, receipt: { queueItemId: "queued" } };
}

test("opening reads cannot exhaust the native WebSocket queue before a follow-up write", async t => {
  let waiting = 0;
  const { host, frames, send } = await openingComposer(t, (frame, respond) => {
    // NSH has eight command slots, including the outstanding receive.
    if (waiting === 7) return Promise.reject(Object.assign(Error(
      "WebSocket command queue is full; wait for an outstanding operation"), { code: "ERR_NSH_QUOTA_EXCEEDED" }));
    waiting++;
    return new Promise(resolve => setImmediate(() => { waiting--; resolve(respond()); }));
  }, commandId => ({ commandId, admissionState: "notFound", submissionUnknown: true }));
  const reads = Array.from({ length: 7 }, () => host.readFrozenReceipt(context.projectId, crypto.randomUUID()));
  await Promise.all([...reads, send("2")]);
  assert.deepEqual(frames.map(frame => frame.params.text), ["2"]);
});

test("a synchronous native refusal before writing leaves no phantom submission lock", async t => {
  const { frames, composer, send } = await openingComposer(t, (frame, respond) => {
    if (frame.method === "session.send") throw Error("socket closed");
    return respond();
  });
  await assert.rejects(send("2"), { notDispatched: true });
  assert.equal(frames.length, 0);
  assert.equal(composer.submissions.sendPending, undefined);
});

test("native command channel refusal is definite even when delivered as a rejected Promise", async t => {
  const { frames, composer, send } = await openingComposer(t, async (frame, respond) => {
    if (frame.method === "session.send") throw Object.assign(
      Error("WebSocket command queue is full; wait for an outstanding operation"), { code: "ERR_NSH_QUOTA_EXCEEDED" });
    return respond();
  });
  await assert.rejects(send("2"), { notDispatched: true });
  assert.equal(frames.length, 0);
  assert.equal(composer.submissions.sendPending, undefined);
});

test("a lost write acknowledgement holds the original ID through notFound without replay or overtaking", async t => {
  const writes = [], reads = [];
  const trace = t.mock.method(console, "warn", () => {});
  const { composer, send } = await openingComposer(t, (frame, respond) => {
    if (frame.method !== "session.send") return respond();
    writes.push(frame.commandId);
    return Promise.reject(Error("lost acknowledgement"));
  }, commandId => {
    reads.push(commandId);
    return reads.length === 1 ? { commandId, admissionState: "notFound", submissionUnknown: true } : acceptedSend(commandId);
  });
  await assert.rejects(send("2"));
  const original = composer.submissions.sendPending.commandId;
  assert.equal(await composer.check(), undefined);
  await assert.rejects(send("3"), /Submission pending/);
  assert.equal((await composer.check()).commandId, original);
  assert.equal(composer.submissions.sendPending, undefined);
  assert.deepEqual(writes, [original]);
  assert.deepEqual(reads, [original, original]);
  assert.deepEqual(trace.mock.calls.map(call => call.arguments), [["composer.submission", "session.send", "WRITE_FAILED"]]);
});

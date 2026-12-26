import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { test } from "node:test";
import protocol from "../../../schemas/areal-host-protocol-v1.json" with { type: "json" };

const Ajv = createRequire(new URL("../../gui/package.json", import.meta.url))("ajv/dist/2020.js");
const ajv = new Ajv({ strict: false, logger: false });
ajv.addFormat("uuid", /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);

// Node 直接运行 NSH 的 TS 源码，只替换原生模块，保留真实握手、请求组装和序列化。
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === "areal-nsh-native" || name === "websocket" || name === "nsh") {
      const source =
        "export class SessionBridge { sendReceipt() { return '{}'; } } export const connect = undefined, signal = value => () => value";
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
    }
    return next(name.startsWith(".") && !name.endsWith(".ts") ? name + ".ts" : name, context);
  },
});
const { createOrdinaryHostWsAdapter } = await import("../transports/localHostTransport");
const { commands } = await import("../app-shell/commands");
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

async function transport(t, ticket = {}, options, handshake = hello) {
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
      async write(raw) {
        const frame = JSON.parse(raw);
        const { id, method, commandId } = frame;
        if (commandId && hello.writeMethods.includes(method)) frames.push(frame);
        const result =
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
  return { host, frames };
}

function checkFrame(frame, method) {
  // 与 loopback.rs 一致，剥离本机版本号后按 Gateway 对应方法校验。
  const { version, ...request } = frame;
  assert.equal(version, 1);
  const ref = protocol["x-current"].remote.methods[method].request;
  const validate = ajv.compile({ $defs: protocol.$defs, $ref: ref });
  assert.ok(validate(request), ajv.errorsText(validate.errors));
  assert.ok(request.commandId);
}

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

test("local desktop distinguishes native settings, terminal grants and web surface readiness", async (t) => {
  for (const bundled of [false, true]) {
    const { host } = await transport(t, {
      principal: "local-desktop",
      localCapabilities: ["browserNativeV1",
        ...(bundled ? ["nativeDesktopV2"] : [])],
    }, undefined, { ...hello, writeMethods: [...hello.writeMethods, "manage.read", "desktop.command", "tasks.read"] });
    const caps = host.authority().capabilities;
    assert.equal(caps.canManageSurface, false);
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
      methods: [...hello.methods, "web.mintSurfaceBootstrap", "web.redeemSurfaceBootstrap", "web.revokeSurfaceBootstrap"],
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

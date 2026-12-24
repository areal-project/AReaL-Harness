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
    if (name === "areal-nsh-native" || name === "websocket") {
      const source =
        "export class SessionBridge { sendReceipt() { return '{}'; } } export const connect = undefined";
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
    }
    return next(name.startsWith("../") ? name + ".ts" : name, context);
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

async function transport(t) {
  const frames = [];
  let deliver;
  const host = createOrdinaryHostWsAdapter(
    () => ({
      origin: "http://127.0.0.1:1",
      websocketUrl: "ws://127.0.0.1:1/host/socket",
      hostId: hello.hostId,
      generation: hello.generation,
      principal: "test",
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
        if (hello.writeMethods.includes(method)) frames.push(frame);
        const result =
          method === "hello"
            ? hello
            : method === "shell.subscribe"
              ? { ...connection, subscriptionId: "shell", snapshot: {} }
              : method === "session.open"
                ? {
                    ...connection,
                    projectId: context.projectId,
                    serviceGeneration: context.serviceGeneration,
                    threadId: "thread",
                    subscriptionId: "session",
                    snapshot: { thread: { id: "thread" } },
                  }
                : { commandId, admissionState: "accepted" };
        deliver(JSON.stringify({ version: 1, id, result }));
      },
    }),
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
    { turnId: "turn", interactionId: "question", argumentsDigest: "a".repeat(64) },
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

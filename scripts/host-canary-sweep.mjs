// 本机控制连接负责准备夹具和本机专属查询，桌面网关的查询走真实 WebSocket。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { connect } from "node:net";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import Ajv from "ajv/dist/2020.js";
import WebSocket from "ws";
import { addHostProtocolSchemas } from "../clients/gui/scripts/host-protocol-schema-registry.cjs";
import { lockFree } from "./host-release-soak.mjs";

export const secrets = {
  SWEEP_PROVIDER_KEY: "sk-areal-canary-9f8e7d6c5b4a",
  SWEEP_MCP_TOKEN: "areal-mcp-canary-secret-42",
  AUTHORIZATION: "Bearer areal-canary+token/42=",
};
const needles = Object.values(secrets).flatMap((value) => [
  value,
  encodeURIComponent(value),
  encodeURIComponent(value).replace(/%[A-F\d]{2}/g, (s) => s.toLowerCase()),
  Buffer.from(value).toString("base64"),
  Buffer.from(value).toString("base64url"),
]);

export function scan(value) {
  if (typeof value === "string") {
    if (needles.some((needle) => value.includes(needle))) throw new Error("canary leak");
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      scan(key);
      scan(child);
    }
  }
}

const json = (path) => JSON.parse(fs.readFileSync(path, "utf8"));
const schema = json(new URL("../schemas/areal-host-protocol-v1.json", import.meta.url));
const ajv = new Ajv({ strict: false, logger: false });
ajv.addFormat("uuid", /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i);
ajv.addKeyword({
  keyword: "x-maxUtf8Bytes",
  type: "string",
  validate: (n, s) => Buffer.byteLength(s) <= n,
});
addHostProtocolSchemas(
  ajv,
  schema,
  json(new URL("../schemas/areal-core-v1.json", import.meta.url)),
);

function check(ref, value) {
  assert(ref);
  const validate = ajv.getSchema(schema.$id + ref);
  if (!validate(value)) throw new Error(ref + ": " + ajv.errorsText(validate.errors.slice(-2)));
}

function connection(transport, stream, event, send, failures) {
  let pending, failure;
  const fail = (error) => {
    failure ??= error;
    if (pending) pending.reject(failure);
    else failures.push(failure);
  };
  stream.on("error", () => fail(new Error("Host transport failed")));
  stream.on("close", () => {
    if (pending) fail(new Error("Host closed before reply"));
  });
  stream.on(event, (bytes) => {
    try {
      const text = bytes.toString();
      scan(text);
      let reply;
      try {
        reply = JSON.parse(text);
      } catch {
        throw new Error("invalid Host JSON");
      }
      scan(reply);
      if (reply.method) {
        const ref = schema["x-current"][transport].events[reply.method];
        return check(ref?.schema ?? ref, reply);
      }
      assert(pending && pending.id === reply.id, "unexpected Host reply");
      pending.resolve(reply);
      pending = undefined;
    } catch (error) {
      fail(error);
    }
  });
  return async (method, params = {}) => {
    if (failure) throw failure;
    const id = randomUUID();
    const request = { id, method, params };
    const frame = { version: 1, ...request };
    // 网关转发方法去掉版本字段后复用 Remote 契约。
    const direct = schema["x-current"][transport].methods[method];
    const spec = direct ?? schema["x-current"].remote.methods[method];
    check(spec.request, direct ? frame : request);
    const response = new Promise((resolve, reject) => {
      pending = { id, resolve, reject };
    });
    const timer = setTimeout(() => fail(new Error(method + " timed out")), 15000);
    try {
      send(JSON.stringify(frame));
      const reply = await response;
      if (reply.error) throw new Error(method + " failed: " + reply.error.code);
      assert(reply.version === 1 && Object.keys(reply).length === 3 && "result" in reply);
      check(spec.result, reply.result);
      return reply.result;
    } finally {
      clearTimeout(timer);
    }
  };
}

function seed(root, home) {
  fs.mkdirSync(home);
  fs.mkdirSync(root + "/w");
  fs.writeFileSync(
    home + "/config.toml",
    `schema_version=2
[model]
provider="fixture"
name="fixture"
[model.providers.fixture]
name="Sweep"
endpoint="http://127.0.0.1:1/v1/responses"
protocol="responses"
api_key_env="SWEEP_PROVIDER_KEY"
models=[{id="fixture"}]
`,
  );
  const mcp = home + "/plugins/local-mcp";
  const write = (path, value) => fs.writeFileSync(mcp + path, JSON.stringify(value));
  fs.mkdirSync(mcp + "/.agents/plugins", { recursive: true });
  fs.mkdirSync(mcp + "/plugins/sweep/.codex-plugin", { recursive: true });
  write("/plugins/sweep/.codex-plugin/plugin.json", { name: "sweep", version: "1.0.0" });
  write("/.agents/plugins/marketplace.json", {
    name: "local-mcp",
    plugins: [
      { name: "sweep", source: { source: "local", path: "./plugins/sweep" }, category: "MCP" },
    ],
  });
  const sweep = {
    url: "http://127.0.0.1:1/mcp",
    bearer_token_env_var: "SWEEP_MCP_TOKEN",
    env_http_headers: { "X-Authorization": "AUTHORIZATION" },
  };
  write("/plugins/sweep/.mcp.json", { mcpServers: { sweep } });
  return {
    HOME: root,
    TMPDIR: root,
    PATH: process.env.PATH,
    OTEL_SDK_DISABLED: "true",
    AREAL_HARNESS_HOME: home,
    AREAL_HARNESS_SERVICE_HOME: home,
    AREAL_CORE_HOME: root + "/core",
    AREAL_CORE_USER_HOME: root,
    AREAL_GUI_USER_DATA: root + "/gui",
    ...secrets,
  };
}

async function waitFor(done, label) {
  const deadline = Date.now() + 15000;
  while (!done()) {
    assert(Date.now() < deadline, label);
    await delay(30);
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}

async function main() {
  const binary = resolve(
    process.env.AREAL_TEST_BIN_DIR ??
      (fs.existsSync("target/debug/areal") ? "target/debug" : "target/release"),
    "areal",
  );
  fs.accessSync(binary, fs.constants.X_OK);
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/acs-"));
  const home = root + "/h",
    binding = home + "/host/auth-binding.json";
  let host, socket, ws, local, generation, stopRequest;
  const failures = [],
    pids = new Set();
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => {
      failures.push(new Error("sweep interrupted"));
      ws?.terminate();
    });
  const stop = () => {
    stopRequest = randomUUID();
    return local("host.stop", {
      requestId: stopRequest,
      expectedGeneration: generation,
      strategy: "cancel",
    });
  };
  try {
    const env = seed(root, home);
    const fd = fs.openSync(root + "/stdio.log", "a", 0o600);
    try {
      host = spawn(binary, ["host", "run"], {
        env,
        cwd: root,
        detached: true,
        stdio: ["ignore", fd, fd],
      });
    } finally {
      fs.closeSync(fd);
    }
    await once(host, "spawn");
    pids.add(host.pid);
    await waitFor(() => fs.existsSync(binding) || !alive(host.pid), "Host startup timed out");
    const identity = json(binding).identity;
    assert.equal(identity.pid, host.pid);
    generation = identity.generation;
    const expected = { expectedGeneration: generation };
    socket = connect(identity.socketPath);
    await once(socket, "connect", { signal: AbortSignal.timeout(15000) });
    const lines = createInterface({ input: socket });
    local = connection("local", lines, "line", (s) => socket.write(s + "\n"), failures);
    const hello = await local("hello", {
      protocolVersions: [1],
      capabilities: ["nativeDesktopV2", "browserRuntimeV1"],
      authToken: json(identity.authFile),
    });
    assert(hello.generation === generation && hello.pid === host.pid);
    await local("worktree.project.add", {
      ...expected,
      commandId: randomUUID(),
      root: root + "/w",
    });
    const ticket = await local("web.ticket", {
      ...expected,
      ownerNonce: hello.ownerNonce,
      origin: "areal-ui://app",
    });
    ws = new WebSocket(ticket.websocketUrl, { origin: ticket.origin, handshakeTimeout: 15000 });
    await once(ws, "open");
    const rpc = connection("loopback", ws, "message", (s) => ws.send(s), failures);
    const session = await rpc("hello", {
      ...expected,
      protocolVersions: [1],
      capabilities: ["gui-read-v1", "gui-write-v1"],
      ticket: ticket.ticket,
    });
    assert(session.generation === generation && session.hostId === identity.hostId);
    const { snapshot, subscriptionId } = await rpc("shell.subscribe");
    await rpc("shell.unsubscribe", { subscriptionId });
    const {
      projectId,
      alias: { sourceId },
    } = snapshot.projects.find((p) => p.workspace === root + "/w");
    const { service } = await local("project.ensure", {
      ...expected,
      projectId,
      requestId: randomUUID(),
    });
    assert(service.hostPid > 1 && service.corePid > 1 && service.dataDir.startsWith(root + "/"));
    pids.add(service.hostPid);
    pids.add(service.corePid);
    const reads = [];
    for (const method of [
      "projects.list",
      "host.activity",
      "host.updateStatus",
      "host.stopState",
      "web.endpoint",
      "web.devices",
      "backend.status",
      "diagnostics.collect",
    ]) {
      await local(method);
      reads.push(method);
    }
    for (const method of [
      "host.shellSettings.read",
      "host.sessionEnv.names",
      "projectless.summary",
      "browser.runtime.status",
    ]) {
      await local(method, expected);
      reads.push(method);
    }
    for (const [method, params] of [
      ["providers.read", { sourceId, operation: "list" }],
      ["analytics.read"],
      ["schedules.list"],
      ["plugins.read", { operation: "plugins" }],
      ["plugins.read", { operation: "mcp" }],
      ["plugins.read", { operation: "plugin", id: "sweep@local-mcp" }],
      ["manage.read", { sourceId, projectId, operation: "plugins" }],
      ["tasks.read", { sourceId, operation: "list" }],
      ["worktree.read", { sourceId, operation: "worktreeList" }],
      ["feedback.read", { sourceId, operation: "status" }],
      ["bots.read", { operation: "status" }],
      ["resources.status", expected],
      ["diagnostics.healthSummary"],
      ["side.list", { ...expected, projectId, sourceThreadId: "sweep" }],
      ["host.status"],
    ]) {
      const result = await rpc(method, params);
      if (method === "providers.read")
        assert(JSON.stringify(result).includes("SWEEP_PROVIDER_KEY"), "provider seed missing");
      if (params?.operation === "mcp")
        for (const key of ["SWEEP_MCP_TOKEN", "AUTHORIZATION"])
          assert(JSON.stringify(result).includes(key), "MCP seed missing");
      if (method === "host.status")
        assert(result.projects.some((p) => p.service?.generation === service.generation));
      reads.push(params?.operation ? method + "(" + params.operation + ")" : method);
    }
    ws.close();
    await once(ws, "close");
    const receipt = await stop();
    assert(
      receipt.requestId === stopRequest &&
        receipt.generation === generation &&
        receipt.hostId === identity.hostId,
    );
    assert.equal(receipt.state, "completed");
    assert(
      receipt.projects.some(
        (p) => p.serviceGeneration === service.generation && p.receipt.state === "completed",
      ),
    );
    await waitFor(() => host.exitCode !== null, "Host did not exit");
    assert.equal(host.exitCode, 0);
    for (const name of ["service.lock", "owner.lock"])
      assert(lockFree(service.dataDir + "/" + name));
    assert(
      lockFree(home + "/host.lock") &&
        !fs.existsSync(binding) &&
        !fs.existsSync(identity.socketPath),
    );
    assert(![...pids].some(alive) && !alive(-host.pid), "leaked processes");
    console.log(JSON.stringify({ reads, pids: pids.size }));
  } catch (error) {
    failures.push(error);
  } finally {
    const attempt = async (action) => {
      try {
        await action();
      } catch (e) {
        failures.push(e);
      }
    };
    await attempt(() => ws?.terminate());
    if (!stopRequest && local && generation)
      await attempt(async () => {
        if (!alive(host.pid)) return;
        await stop();
        await waitFor(() => !alive(host.pid), "fallback stop failed");
      });
    await attempt(() => socket?.destroy());
    // 服务可脱离 Host 进程组，回收范围仅限本次独立进程组与已确认的 PID。
    if (host?.pid)
      for (const pid of [-host.pid, ...pids])
        await attempt(async () => {
          if (!alive(pid)) return;
          process.kill(pid, "SIGKILL");
          await waitFor(() => !alive(pid), "process leaked");
        });
    await attempt(async () => {
      const files = fs.readdirSync(root, { recursive: true, withFileTypes: true });
      // 内置技能快照目录只读，先恢复隔离副本的删除权限。
      for (const f of files)
        if (f.isDirectory()) fs.chmodSync(resolve(f.parentPath, f.name), 0o700);
      for (const f of files) {
        const file = resolve(f.parentPath, f.name);
        if (f.isFile() && /\.log(\.|$)|diagnostics\/|\.jsonl$/.test(file))
          await attempt(() => scan(fs.readFileSync(file, "utf8")));
      }
    });
    await attempt(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  }
  if (failures.length) throw new AggregateError(failures, "Host sweep failed");
  console.log("leaks=0 INVALID_PARAMS=0 COMMAND_FAILED=0 leakedPids=0");
}
if (import.meta.main) await main();

// 从发行目录启动真实 Host，并使用 NSH 的窗口票据、终端会话和回收路径。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once, on } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const hooks = registerHooks({
  resolve(name, ctx, next) {
    return next(name.startsWith(".") && !name.endsWith(".ts") ? name + ".ts" : name, ctx);
  },
});
const { terminalWindow } = await import("../clients/nsh/transports/windowTerminal.ts");
const { windowChannel } = await import("../clients/nsh/features/terminal/windowChannel.ts");
const { Session } = await import("../clients/nsh/features/terminal/session.ts");
const { drainAppTerminals } = await import("../clients/nsh/shared/terminalDrain.ts");
hooks.deregister();

assert(process.argv[2], "set APP to a packaged macOS application");
const binary = resolve(process.argv[2], "Contents/Resources/areal-core/bin/areal");
const root = await realpath(await mkdtemp(join(tmpdir(), "pty-")));
const home = join(root, "h"),
  cwd = join(root, "w");
const env = {
  HOME: root,
  TMPDIR: root,
  PATH: process.env.PATH,
  LANG: "C.UTF-8",
  SHELL: "/bin/sh",
  TERM: "xterm-256color",
  AREAL_CORE_SANDBOX_PROFILE: "native",
  AREAL_HARNESS_HOME: home,
  AREAL_HARNESS_SERVICE_HOME: home,
  AREAL_CORE_USER_HOME: root,
  AREAL_CORE_HOME: join(root, "c"),
  AREAL_GUI_USER_DATA: join(root, "g"),
  NO_PROXY: "127.0.0.1,localhost",
  OTEL_SDK_DISABLED: "true",
};
async function run(exe, ...args) {
  const child = promisify(execFile)(exe, args, { env, cwd, timeout: 40000 });
  child.child.stdin.end();
  return (await child).stdout;
}
const cli = async (...args) => JSON.parse(await run(binary, ...args));
const model = createServer(async (request, response) => {
  for await (const _ of request) {
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(
    'data: {"choices":[{"index":0,"delta":{"content":"Ready."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  );
});
let target, socket, primaryError;
const owned = new Set();
async function attempt(action) {
  try {
    await action();
  } catch (error) {
    primaryError ??= error;
  }
}
function signal(pid, value = 0) {
  try {
    process.kill(pid, value);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}
async function waitForExit() {
  const deadline = Date.now() + 10000;
  do {
    for (const pid of owned) if (!signal(pid)) owned.delete(pid);
    if (!owned.size) return;
    await delay(50);
  } while (Date.now() < deadline);
  if (!primaryError) assert.fail("processes still running: " + [...owned].join(", "));
}
// setsid 后按隔离目录补齐脱离的进程，再收集命令行没有路径的后代。
async function collect() {
  if (target?.pid > 1) owned.add(target.pid);
  const { stdout } = await promisify(execFile)("ps", ["-axww", "-o", "pid=,ppid=,command="], {
    maxBuffer: 32 << 20,
  });
  const rows = [...stdout.matchAll(/^ *(\d+) +(\d+) +(.*)$/gm)];
  for (const [, pid, , command] of rows) if (command.includes(root + "/")) owned.add(Number(pid));
  for (let size = 0; size !== owned.size;) {
    size = owned.size;
    for (const [, pid, parent] of rows) if (owned.has(Number(parent))) owned.add(Number(pid));
  }
}
try {
  for (const path of [home, cwd, env.AREAL_CORE_HOME, env.AREAL_GUI_USER_DATA])
    await mkdir(path, { mode: 0o700 });
  await run("git", "init", "-q");
  await run(
    "git",
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "seed",
  );
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const config = join(home, "config.toml");
  await writeFile(
    config,
    `schema_version=1
[model]
catalog_version=1
provider="fixture"
name="fixture"
[model.providers.fixture]
protocol="chat-completions"
endpoint="http://127.0.0.1:${model.address().port}/v1/chat/completions"
models=[{id="fixture",enabled=true}]
[trajectory]
enabled=false
endpoint="http://127.0.0.1:1/ingest"
spool_dir="${root}/spool"
`,
    { mode: 0o600 },
  );
  ({ target } = await cli("host", "ensure-running", "--json"));
  const { session_id: threadId } = await cli(
    "exec",
    "Hello",
    "--output-format",
    "json",
    "--no-session-name",
    "--model",
    "fixture:fixture",
    "--workspace",
    cwd,
    "--config",
    config,
    "--allow-write",
    "--permissions",
    "ASK_PERMISSIONS",
  );
  assert(threadId);
  const { projects } = await cli("host", "status", "--json");
  const { projectId } = projects.find((p) => p.registration.workspace === cwd).registration;
  const { identity } = JSON.parse(await readFile(join(home, "host/auth-binding.json"), "utf8"));
  assert.equal(identity.pid, target.pid);
  socket = connect(identity.socketPath);
  socket.setTimeout(15000, () => socket.destroy());
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  async function local(method, params) {
    const id = crypto.randomUUID();
    socket.write(JSON.stringify({ version: 1, id, method, params }) + "\n");
    for (;;) {
      const line = await lines.next();
      assert(!line.done, method);
      const frame = JSON.parse(line.value);
      if (frame.method) continue;
      assert.equal(frame.id, id);
      assert(!frame.error, method + " " + frame.error?.code);
      return frame.result;
    }
  }
  const { hostId, generation, ownerNonce } = await local("hello", {
    authToken: JSON.parse(await readFile(identity.authFile, "utf8")),
    protocolVersions: [1],
    capabilities: ["nativeDesktopV2", "lifecycleV2"],
  });
  assert.equal(generation, target.generation);
  let settled = false;
  const parent = {
    hostId,
    generation,
    current: () => !socket.destroyed,
    async localCall(method, fields) {
      const params = { ...fields, expectedGeneration: generation, ownerNonce };
      if (method === "web.ticket") params.origin = "areal-nsh://app";
      const result = await local(method, params);
      if (method === "web.ticket") this.websocketUrl = result.websocketUrl;
      if (method === "terminals.settle") settled = result.cleanupConfirmed;
      return result;
    },
  };
  const open = async (url, options) => {
    const ws = new WebSocket(url, options);
    const stream = on(ws, "message", { close: ["close"] });
    await once(ws, "open", { signal: AbortSignal.timeout(5000) });
    return {
      write: async (data) => ws.send(data),
      read: async () => (await stream.next()).value?.[0].data,
      close: async () => ws.close(),
    };
  };
  const host = {
    authority: () => ({ nativeDesktop: true }),
    connectionIdentity: () => ({ connectionId: ownerNonce }),
    openTerminalWindow: () => terminalWindow(projectId, parent, open),
    workbenchRead: assert.fail,
    workbenchWrite: assert.fail,
  };
  const pending = new Map();
  const store = {
    getItem: async (key) => pending.get(key) ?? null,
    setItem: async (key, value) => pending.set(key, value),
    removeItem: async (key) => pending.delete(key),
  };
  let output = "";
  const session = new Session(
    store,
    "pty",
    { projectId, threadId },
    () => windowChannel(host),
    (text) => {
      output += text;
    },
    () => {},
  );
  try {
    await session.start();
    session.input.write("printf 'result=%s\\n' 731\n");
    const deadline = Date.now() + 10000;
    while (!output.includes("result=731") && Date.now() < deadline) await delay(50);
    assert(output.includes("result=731"), "missing PTY output");
  } catch (error) {
    primaryError = error;
  } finally {
    await attempt(collect);
    await attempt(drainAppTerminals);
    await attempt(() => session.stop());
  }
  if (primaryError) throw primaryError;
  assert(settled, "terminal cleanup not confirmed");
  const rss = [];
  for (let i = 0; i < 28; i++) {
    const kib = Number(await run("ps", "-p", String(target.pid), "-o", "rss="));
    assert(Number.isSafeInteger(kib) && kib > 0);
    rss.push(kib / 1024);
    await delay(200);
  }
  console.log("Host RSS (MiB)", {
    min: Math.min(...rss),
    max: Math.max(...rss),
    samples: rss.length,
  });
  assert(Math.max(...rss) < 250, "packaged Host RSS reached 250 MiB");
} catch (error) {
  primaryError = error;
} finally {
  try {
    await attempt(collect);
    await attempt(() => socket?.destroy());
    await attempt(() => model.close());
    await attempt(() => model.closeAllConnections());
    if (target) {
      await attempt(async () => {
        const stopped = await cli(
          "host",
          "stop",
          "--expected-generation",
          target.generation,
          "--cancel",
          "--json",
        );
        if (!primaryError) assert.equal(stopped.state, "completed");
        if (stopped.state === "completed") await waitForExit();
      });
    }
    if (primaryError) {
      await attempt(collect);
      for (const pid of owned) if (pid > 1) await attempt(() => signal(pid, "SIGKILL"));
      await attempt(waitForExit);
    }
  } finally {
    await attempt(() => promisify(execFile)("chmod", ["-R", "u+w", root]));
    await attempt(() => rm(root, { recursive: true, force: true }));
  }
}
if (primaryError) throw primaryError;
console.log("PASS packaged CLI thread, NSH terminal output and window cleanup");

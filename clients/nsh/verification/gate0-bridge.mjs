import { spawn, execFileSync } from "node:child_process";
import { constants, openSync, closeSync, readSync, writeSync } from "node:fs";
import { once, on } from "node:events";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import assert from "node:assert/strict";

export async function clients(root, env, validate) {
  const commands = join(root, "commands"),
    results = join(root, "results");
  execFileSync("mkfifo", [commands, results], { env });
  const input = openSync(commands, "r+"),
    output = openSync(results, constants.O_RDWR | constants.O_NONBLOCK);
  const bridge = spawn(
    resolve(
      process.env.NSH_GATE_BRIDGE ?? "clients/nsh/ext/areal-nsh-native/target/debug/examples/gate0",
    ),
    [],
    { env, cwd: root, stdio: [input, "ignore", "inherit"] },
  );
  const exited = once(bridge, "exit");
  await once(bridge, "spawn");
  let count = 0;
  function invoke(index, method, ...args) {
    const data = Buffer.from(JSON.stringify([index, [method, ...args]]) + "\n");
    for (let i = 0; i < data.length;) i += writeSync(input, data, i, data.length - i);
    const chunks = [],
      until = Date.now() + 62000;
    const signal = new Int32Array(new SharedArrayBuffer(4));
    do {
      const b = Buffer.alloc(65536);
      let n;
      try {
        n = readSync(output, b);
      } catch (error) {
        if (error.code !== "EAGAIN" || Date.now() > until) throw error;
        Atomics.wait(signal, 0, 0, 1);
        continue;
      }
      assert(n);
      chunks.push(b.subarray(0, n));
    } while (chunks.at(-1)?.at(-1) !== 10);
    const reply = JSON.parse(Buffer.concat(chunks).toString());
    if (reply.Err) throw Error(method + "/" + reply.Err);
    return reply.Ok;
  }
  class SessionBridge {
    static connectHost() {
      return invoke(0, "connectHost");
    }
    static localSettings(...args) {
      return invoke(0, "localSettings", ...args);
    }
    static confirmSurfaceParent(...args) {
      return invoke(0, "confirmSurfaceParent", ...args);
    }
    static releaseNativeParent(...args) {
      return invoke(0, "releaseNativeParent", ...args);
    }
    constructor() {
      const index = ++count;
      return new Proxy(this, {
        get(_, name) {
          if (
            ["freshness", "historyStateJson", "pendingUnknownCount", "snapshotJson"].includes(name)
          )
            return invoke(index, name);
          return (...args) => invoke(index, name, ...args);
        },
      });
    }
  }
  globalThis.gateBridge = SessionBridge;
  const hooks = registerHooks({
    resolve(name, ctx, next) {
      if (["areal-nsh-native", "nsh", "websocket"].includes(name)) {
        const stub =
          "export const SessionBridge=new Proxy(class {},{get(_,name){return globalThis.gateBridge[name]},construct(_,args){return new globalThis.gateBridge(...args)}}),connect=undefined,signal=v=>()=>v,Storage={on(){return ()=>{}}};";
        return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stub) };
      }
      return next(name.startsWith(".") && !/\.[a-z]+$/.test(name) ? name + ".ts" : name, ctx);
    },
  });
  const { createOrdinaryHostWsAdapter } = await import("../transports/localHostTransport.ts");
  const { ExistingThreadWorkflow } = await import("../features/chat/workflows.ts");
  const { Composer } = await import("../features/chat/composer/controller.ts");
  const { SkillsController } = await import("../features/settings/crud/skills.ts");
  const { PluginController } = await import("../features/settings/crud/plugins.ts");
  const { ModelsController } = await import("../features/settings/crud/models.ts");
  const editors = await import("../features/settings/controls/editors.ts");
  const services = await import("../features/settings/controls/services.ts");
  hooks.deregister();
  const requests = [],
    errors = [],
    notices = [],
    settings = [],
    streams = [];
  let view;
  const openSocket = async (url, { headers }) => {
    const ws = new WebSocket(url, { headers });
    streams.push(ws);
    const stream = on(ws, "message", { close: ["close"] });
    await once(ws, "open");
    const pending = new Map();
    return {
      async write(data) {
        const { id, method } = JSON.parse(data);
        validate(method, JSON.parse(data));
        requests.push(method);
        pending.set(id, method);
        ws.send(data);
      },
      async read() {
        const { value, done } = await stream.next();
        if (done) return null;
        const data = value[0].toString(),
          response = JSON.parse(data);
        if (response.error) {
          errors.push([pending.get(response.id), response.error.code]);
          console.log("NSH RPC ERROR", errors.at(-1));
        }
        if (response.id) {
          if (!response.error) validate(pending.get(response.id), response.result, true);
          pending.delete(response.id);
        }
        return data;
      },
      async close() {
        ws.close();
      },
    };
  };
  const app = createOrdinaryHostWsAdapter(
    () => JSON.parse(SessionBridge.connectHost()),
    openSocket,
    {
      settingsLocalCall: async (t, m, p) =>
        JSON.parse(
          SessionBridge.localSettings(t.hostId, t.generation, t.connectionId, m, JSON.stringify(p)),
        ),
      onNotice: (body) => notices.push(body),
      onShellSettings: (s) => settings.push(s),
    },
  );
  const { desktopEvents } = await import("../transports/nativeDesktop.ts");
  return {
    app,
    requests,
    errors,
    notices,
    settings,
    desktopEvents,
    streams,
    editors,
    services,
    connect: () => SessionBridge.connectHost(),
    local: (m, p) => app.localSettings(m, p, app.connectionIdentity().connectionId),
    ExistingThreadWorkflow,
    Composer,
    SkillsController,
    PluginController,
    ModelsController,
    async start() {
      await app.subscribeShell((frame) => {
        if (frame.snapshot) view = frame.snapshot;
      });
      assert(app.authority().nativeDesktop);
    },
    get view() {
      return view;
    },
    async close() {
      app.close();
      for (const ws of streams) ws.terminate();
      bridge.kill();
      await exited;
      closeSync(input);
      closeSync(output);
    },
  };
}

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { createServer } from "node:net";
import { stat, chmod } from "node:fs/promises";
import { dirname } from "node:path";
import { once } from "node:events";

type Pin = { path: string; sha256: string };
type Deployment = {
  runtime: string;
  hostGeneration: () => string;
  worker: Pin;
  chromium: Pin;
  node: Pin;
  library: string;
  scratch: string;
  workspace: string;
  workspaces?: ReadonlyMap<string, string>;
  generation: string;
  principal: string;
  controlPorts: () => number[];
  projectId: string;
};
type Request = {
  generation: string;
  id: string;
  method: string;
  params: { viewport?: { width: number; height: number; scale: number } };
  fence: {
    page: {
      sessionId: string;
      providerGeneration: string;
      pageId: string;
      target: { projectId: string };
    };
  };
};
type Result = Record<string, unknown>;
function launch(config: Deployment) {
  const pin = (value: Pin) => [value.path, value.sha256];
  const child = spawn(
    config.runtime,
    [
      ...pin(config.worker),
      ...pin(config.chromium),
      ...pin(config.node),
      config.library,
      config.scratch,
      config.workspace,
      config.hostGeneration(),
      config.principal,
    ],
    { env: {}, detached: false, stdio: ["pipe", "pipe", "ignore"] },
  );
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<string, (result: Result) => void>();
  let clean = false,
    ready = false;
  const finished = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => {
      ready = false;
      for (const reply of pending.values()) reply({ error: "lost" });
      resolve(code === 0 && clean);
    });
  });
  child.stdin.on("error", () => {});
  const started = new Promise<boolean>((resolve) => {
    lines.on("line", (line) => {
      if (line === "READY") {
        ready = true;
        resolve(true);
        return;
      }
      if (line === "CLEAN") {
        ready = false;
        clean = true;
        child.stdin.end();
        return;
      }
      try {
        const { id, result, policy } = JSON.parse(line);
        if (policy) {
          const ports = config.controlPorts();
          if (!ports.length) throw Error();
          child.stdin.write(JSON.stringify({ policy, ports }) + "\n");
          return;
        }
        pending.get(id)?.(result);
        pending.delete(id);
      } catch {
        child.stdin.end();
      }
    });
    void finished.then(() => resolve(false));
  });
  return {
    async send(request: Request): Promise<Result> {
      if (!(await started) || !ready || !child.stdin.writable || pending.size >= 8) throw Error();
      return new Promise((resolve) => {
        pending.set(request.id, resolve);
        child.stdin.write(JSON.stringify(request) + "\n");
      });
    },
    stop() {
      child.stdin.end();
      return finished;
    },
    finished,
  };
}

// 部署方独占的私有入口，客户端不能指定进程、路径或站点。
export async function serveModeB(path: string, config: Deployment) {
  const directory = await stat(dirname(path));
  if (directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0)
    throw Error("Private provider directory required");
  const sessions = new Map<
    string,
    { worker: ReturnType<typeof launch>; target: Request["fence"]["page"]["target"] }
  >();
  async function execute(request: Request) {
    const {
      fence: { page },
      method,
    } = request;
    const key = page.sessionId;
    if (
      !key ||
      request.generation !== config.generation ||
      page.providerGeneration !== config.generation ||
      (page.target.projectId !== config.projectId && !config.workspaces?.has(page.target.projectId))
    )
      throw Error();
    if (method === "browser.session.open") {
      if (sessions.has(key) || sessions.size >= 8) throw Error();
      const workspace = config.workspaces?.get(page.target.projectId) ?? config.workspace;
      const worker = launch({ ...config, workspace });
      sessions.set(key, { worker, target: page.target });
    }
    const session = sessions.get(key);
    if (!session || !isDeepStrictEqual(session.target, page.target)) throw Error();
    const { worker } = session;
    if (method === "browser.close") {
      const cleanupConfirmed = await worker.stop();
      sessions.delete(key);
      return { confirmed: cleanupConfirmed, cleanupConfirmed };
    }
    const result = await worker.send(request).catch(() => ({ crashed: true }) as Result);
    if (result.closed || (method === "browser.session.open" && !result.confirmed)) {
      const cleanupConfirmed = await worker.stop();
      sessions.delete(key);
      return { ...result, cleanupConfirmed };
    }
    return result;
  }
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.setTimeout(32000, () => socket.destroy());
    let data = "";
    socket.setEncoding("utf8").on("data", function receive(chunk) {
      data += chunk;
      if (data.length > 1048576) return socket.destroy();
      if (!data.endsWith("\n")) return;
      socket.off("data", receive);
      try {
        const request: Request = JSON.parse(data);
        const { id, generation, fence } = request;
        void execute(request)
          .then((result) => socket.end(JSON.stringify({ id, generation, fence, result }) + "\n"))
          .catch(() => socket.destroy());
      } catch {
        socket.destroy();
      }
    });
  });
  server.listen(path);
  await once(server, "listening");
  await chmod(path, 0o600);
  return async () => {
    server.close();
    return (await Promise.all([...sessions.values()].map(({ worker }) => worker.stop()))).every(
      Boolean,
    );
  };
}

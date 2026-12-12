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
  generation: string;
  principal: string;
  origin: string;
  projectId: string;
};
type Request = {
  generation: string;
  id: string;
  method: string;
  params: { viewport?: { width: number; height: number; scale: number } };
  fence: { page: { providerGeneration: string; pageId: string; target: { projectId: string } } };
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
        clean = true;
        child.stdin.end();
        return;
      }
      try {
        const { id, result } = JSON.parse(line);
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
        child.stdin.write(JSON.stringify({ ...request, origin: config.origin }) + "\n");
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
  const url = new URL(config.origin);
  if (
    url.origin !== config.origin ||
    url.hostname !== "127.0.0.1" ||
    url.protocol !== "http:" ||
    !url.port
  )
    throw Error();
  const pages = new Map<
    string,
    {
      worker: ReturnType<typeof launch>;
      page: Request["fence"]["page"];
      width: number;
      height: number;
    }
  >();
  async function execute(request: Request) {
    const { fence, method, params } = request;
    const { page } = fence;
    if (
      request.generation !== config.generation ||
      page.providerGeneration !== config.generation ||
      page.target.projectId !== config.projectId
    )
      throw Error();
    if (method === "browser.session.open") {
      const viewport = params.viewport;
      if (
        !viewport ||
        viewport.scale !== 1 ||
        viewport.width > 1920 ||
        viewport.height > 1080 ||
        pages.size >= 2 ||
        pages.has(page.pageId)
      )
        throw Error();
      const worker = launch(config);
      pages.set(page.pageId, { worker, page, width: viewport.width, height: viewport.height });
    }
    const entry = pages.get(page.pageId);
    if (!entry || !isDeepStrictEqual(entry.page, page)) throw Error();
    const { worker, width, height } = entry;
    if (method === "browser.close") {
      const cleanupConfirmed = await worker.stop();
      if (cleanupConfirmed) pages.delete(page.pageId);
      return { confirmed: cleanupConfirmed, cleanupConfirmed };
    }
    const result = await worker.send(request);
    return method === "frame" ? { ...result, width, height } : result;
  }
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.setTimeout(12000, () => socket.destroy());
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
    return (await Promise.all([...pages.values()].map(({ worker }) => worker.stop()))).every(
      Boolean,
    );
  };
}

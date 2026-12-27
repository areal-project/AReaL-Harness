import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serveModeB } from "./modeBBroker.js";

type Pin = { path: string; sha256: string };
type Bootstrap = {
  socket: string;
  hostId: string;
  generation: string;
  hostGeneration: string;
  scratch: string;
  binding: string;
  authority: string;
  runtime: Pin;
  worker: Pin;
  chromium: Pin;
  node: Pin;
};

// 私有 stdin 同时负责一次性启动授权和父进程存活检测，丢失即排空并关闭本代。
async function start() {
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const first = await lines.next();
  if (first.done) throw Error();
  const config: Bootstrap = JSON.parse(first.value);
  if (!config.authority || !config.hostId || !config.generation) throw Error();
  const workspaces = new Map<string, string>();
  const stop = await serveModeB(config.socket, {
    runtime: config.runtime.path,
    worker: config.worker,
    chromium: config.chromium,
    node: config.node,
    hostId: config.hostId,
    generation: config.generation,
    hostGeneration: () => config.hostGeneration,
    principal: "local-desktop",
    library: join(__dirname, "..", "playwright-core"),
    scratch: config.scratch,
    projectId: "",
    workspace: "",
    workspaces,
    headed: false,
    authorize(request) {
      const { authority, workspace } = request;
      const project = request.fence.page?.target.projectId ?? request.fence.workspaceId;
      if (authority !== config.authority || !project || !workspace || !workspace.startsWith("/"))
        throw Error();
      if (workspaces.has(project) && workspaces.get(project) !== workspace) throw Error();
      workspaces.set(project, workspace);
      delete request.authority;
      delete request.workspace;
    },
    controlPorts() {
      const { hostId, port } = JSON.parse(readFileSync(config.binding, "utf8"));
      if (hostId !== config.hostId || !Number.isSafeInteger(port) || port < 1 || port > 65535)
        throw Error();
      return [port];
    },
  });
  process.stdout.write("READY\n");
  await lines.next();
  process.exitCode = (await stop()) ? 0 : 1;
}
void start().catch(() => process.exit(1));

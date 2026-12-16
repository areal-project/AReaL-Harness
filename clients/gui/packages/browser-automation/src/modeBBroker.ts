import { spawn, execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { isDeepStrictEqual, promisify } from "node:util";
import { createServer } from "node:net";
import { stat, chmod } from "node:fs/promises";
import { dirname } from "node:path";
import { once } from "node:events";

type Pin = { path: string; sha256: string };
type Deployment = {
  authorize?: (request: Request) => void;
  runtime: string;
  headed?: boolean;
  ephemeral?: boolean;
  hostId?: string;
  displaySession?: Record<string, string>;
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
  startupTimeoutMs?: number;
  stopTimeoutMs?: number;
};
type Request = {
  authority?: string;
  workspace?: string;
  generation: string;
  id: string;
  method: string;
  params: {
    op?: string;
    initialUrl?: string;
    inspect?: boolean;
    expectedProfileGeneration?: number;
    viewport?: { width: number; height: number; scale: number };
  };
  fence: {
    pageGeneration: number;
    documentGeneration: number;
    controlEpoch: number;
    workspaceId?: string;
    providerGeneration?: string;
    page: {
      sessionId: string;
      providerGeneration: string;
      pageId: string;
      target: { projectId: string };
    };
  };
};
type Result = Record<string, unknown>;
// 独立 headless shell 只运行既有隔离测试，部署的 Chromium 默认持久化。
function testShell(config: Deployment) {
  return config.headed === undefined && /headless[-_]shell$/.test(config.chromium.path);
}
function persistent(config: Deployment) {
  return !(config.ephemeral ?? testShell(config));
}
function argumentsFor(config: Deployment, mode: string) {
  const pin = (value: Pin) => [value.path, value.sha256];
  return [
    ...pin(config.worker),
    ...pin(config.chromium),
    ...pin(config.node),
    config.library,
    config.scratch,
    config.workspace,
    config.hostId ?? config.hostGeneration(),
    config.principal,
    mode,
    persistent(config) ? "--persistent" : "--ephemeral",
  ];
}
export function workerEnvironment(config: Deployment) {
  if (!config.headed) return {};
  return Object.fromEntries(
    Object.entries(config.displaySession ?? {}).filter(([key]) =>
      [
        "__CF_USER_TEXT_ENCODING",
        "XDG_RUNTIME_DIR",
        "WAYLAND_DISPLAY",
        "DISPLAY",
        "XAUTHORITY",
      ].includes(key),
    ),
  );
}

// stderr 不可信。只投影固定原因码，不保留路径、参数或原文，也不累积未换行的长输出。
function workerTail() {
  const codes: string[] = [];
  const line = Buffer.alloc(1024);
  let size = 0;
  function finishLine() {
    if (!size) return;
    const text = line.toString("utf8", 0, size);
    size = 0;
    const reason =
      /\b(EACCES|EPERM|ENOENT|ENOMEM|ENOSPC|EMFILE|EPIPE|EADDRINUSE|Unavailable|PermissionDenied|ResourceExhausted)\b/.exec(
        text,
      )?.[1];
    if (codes.length === 32) codes.shift();
    codes.push(reason ?? "redacted");
  }
  return {
    append(chunk: Buffer) {
      for (const byte of chunk) {
        if (byte === 10) finishLine();
        else if (size < line.length) line[size++] = byte;
      }
    },
    report(stage: "startup" | "exit" | "crash") {
      finishLine();
      process.stderr.write(`browser-worker ${stage} ${codes.join(",") || "empty"}\n`);
    },
  };
}

function launch(config: Deployment) {
  const child = spawn(
    config.runtime,
    argumentsFor(config, config.headed ? "--headed" : "--headless"),
    {
      env: workerEnvironment(config),
      detached: false,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const tail = workerTail();
  child.stderr.on("data", tail.append);
  let launched = false;
  let failure: "startup" | "crash" | undefined;
  let generation = 1;
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<string, (result: Result) => void>();
  let clean = false,
    ready = false;
  // 必须大于 Rust supervisor 的分段回收预算（0.5+1+2+3=6.5s）且小于 Host browser.close 的 10s 超时，
  // 避免在合法清理 Chromium 子树并输出 CLEAN 之前提前 SIGTERM 杀掉 owner。
  const startupTimeoutMs = config.startupTimeoutMs ?? (config.headed ? 20_000 : 18_000);
  const stopTimeoutMs = config.stopTimeoutMs ?? 9_000;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let stopTermTimer: ReturnType<typeof setTimeout> | undefined;
  let stopKillTimer: ReturnType<typeof setTimeout> | undefined;
  let stopHardTimer: ReturnType<typeof setTimeout> | undefined;
  let stopPromise: Promise<boolean> | undefined;
  const clearStopTimers = () => {
    if (stopTermTimer !== undefined) {
      clearTimeout(stopTermTimer);
      stopTermTimer = undefined;
    }
    if (stopKillTimer !== undefined) {
      clearTimeout(stopKillTimer);
      stopKillTimer = undefined;
    }
    if (stopHardTimer !== undefined) {
      clearTimeout(stopHardTimer);
      stopHardTimer = undefined;
    }
  };
  const finished = new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (startupTimer !== undefined) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
      clearStopTimers();
      resolve(ok);
    };
    child.once("error", () => done(false));
    child.once("close", (code) => {
      if (!launched) tail.report("startup");
      else if (failure) tail.report(failure);
      else if (code !== 0 || !clean) tail.report("exit");
      ready = false;
      for (const reply of pending.values()) reply({ error: "lost" });
      done(code === 0 && clean);
    });
  });
  child.stdin.on("error", () => {});
  const started = new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (startupTimer !== undefined) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
      resolve(ok);
    };
    startupTimer = setTimeout(() => {
      failure = "startup";
      ready = false;
      // 启动超时先通过关闭 stdin 交由 Rust owner 按分段预算回收子进程树，再由 worker.stop() 兜底升级。
      child.stdin.end();
      settle(false);
    }, startupTimeoutMs);
    startupTimer.unref?.();
    lines.on("line", (line) => {
      if (/^PROFILE [0-9]+$/.test(line)) {
        generation = Number(line.slice(8));
        return;
      }
      if (line === "READY" || line === "READY TEST") {
        launched = true;
        ready = true;
        settle(true);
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
    void finished.then(() => settle(false));
  });
  return {
    async generation() {
      if (!(await started) || !ready) throw Error();
      return generation;
    },
    async send(request: Request): Promise<Result> {
      if (!(await started) || !ready || !child.stdin.writable || pending.size >= 8) throw Error();
      return new Promise((resolve) => {
        pending.set(request.id, (result) => {
          if (result?.crashed === true) failure = "crash";
          else if (
            request.method === "browser.session.open" &&
            !result?.confirmed &&
            !result?.rejected
          )
            failure = "startup";
          resolve(result);
        });
        child.stdin.write(JSON.stringify(request) + "\n");
      });
    },
    stop() {
      if (stopPromise) return stopPromise;
      child.stdin.end();
      stopPromise = new Promise<boolean>((resolve) => {
        let settled = false;
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearStopTimers();
          resolve(ok);
        };
        void finished.then(done);
        // 预留 80% 宽限给 owner 自行回收整个进程树并输出 CLEAN（默认 9s 中占 7.2s > 6.5s）。
        const termDelay = Math.max(10, Math.floor(stopTimeoutMs * 0.8));
        const killDelay = Math.max(termDelay + 10, Math.floor(stopTimeoutMs * 0.9));
        stopTermTimer = setTimeout(() => {
          try {
            child.kill("SIGTERM");
          } catch {
            /* already exited */
          }
        }, termDelay);
        stopTermTimer.unref?.();
        stopKillTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already exited */
          }
        }, killDelay);
        stopKillTimer.unref?.();
        stopHardTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already exited */
          }
          done(false);
        }, stopTimeoutMs);
        stopHardTimer.unref?.();
      });
      return stopPromise;
    },
    finished,
  };
}

// 部署方独占的私有入口，客户端不能指定进程、路径或站点。
export async function serveModeB(path: string, config: Deployment) {
  const directory = await stat(dirname(path));
  if (directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0)
    throw Error("Private provider directory required");
  const clearing = new Set<string>();
  // Host 可在关停响应丢失后再次确认退出。只记本代已核实的原会话，不凭会话缺失宣称成功。
  const closed = new Map<string, Request["fence"]["page"]["target"]>();
  function rememberClosed(page: Request["fence"]["page"]) {
    closed.set(page.sessionId, page.target);
    if (closed.size > 64) closed.delete(closed.keys().next().value!);
  }
  const sessions = new Map<
    string,
    {
      headed: boolean;
      switching?: boolean;
      worker: ReturnType<typeof launch>;
      target: Request["fence"]["page"]["target"];
    }
  >();
  function workspaceConfig(project: string) {
    if (project !== config.projectId && !config.workspaces?.has(project)) throw Error();
    return {
      ...config,
      hostId: config.hostId ?? dirname(path),
      workspace: config.workspaces?.get(project) ?? config.workspace,
    };
  }
  function users(workspace: string) {
    return [...sessions.values()].filter(
      (s) => workspaceConfig(s.target.projectId).workspace === workspace,
    );
  }
  async function manage(request: Request) {
    const { workspaceId, providerGeneration } = request.fence;
    const { op, expectedProfileGeneration } = request.params;
    if (
      !workspaceId ||
      (request.method === "browser.profile.query") !== (op === "status") ||
      providerGeneration !== config.generation ||
      request.generation !== config.generation ||
      (op !== "status" && op !== "clearCache" && op !== "clearAll")
    )
      throw Error();
    const deployment = workspaceConfig(workspaceId);
    const workspace = deployment.workspace;
    if (!persistent(deployment) || clearing.has(workspace)) throw Error();
    const active = users(workspace);
    if (op === "status" && active.length)
      return { profileGeneration: await active[0].worker.generation(), busy: true };
    if (
      active.length ||
      (op !== "status" &&
        (!Number.isSafeInteger(expectedProfileGeneration) || !expectedProfileGeneration))
    )
      throw Error();
    clearing.add(workspace);
    try {
      const args = argumentsFor(deployment, op);
      if (op !== "status") args.push(String(expectedProfileGeneration));
      const { stdout } = await promisify(execFile)(config.runtime, args, {
        env: {},
        timeout: 8000,
        maxBuffer: 256,
      });
      const [generation, busy] = stdout.trim().split(" ");
      if (op === "status" && busy !== "0" && busy !== "1") throw Error();
      const profileGeneration = Number(generation);
      if (!Number.isSafeInteger(profileGeneration) || profileGeneration < 1) throw Error();
      return { profileGeneration, busy: busy === "1", confirmed: true, op };
    } finally {
      clearing.delete(workspace);
    }
  }
  async function execute(request: Request) {
    if (
      request.method === "browser.profile.query" ||
      (request.method === "browser.profile.command" && !request.fence.page)
    )
      return manage(request);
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
    if (closed.has(key)) {
      if (method !== "browser.close" || !isDeepStrictEqual(closed.get(key), page.target))
        throw Error();
      return { confirmed: true, cleanupConfirmed: true };
    }
    if (method === "browser.session.open") {
      if (sessions.has(key) || sessions.size >= 8) throw Error();
      const deployment = workspaceConfig(page.target.projectId);
      if (
        clearing.has(deployment.workspace) ||
        (persistent(deployment) && users(deployment.workspace).length)
      ) {
        rememberClosed(page);
        return { rejected: true, reason: "CONTROL_BUSY", cleanupConfirmed: true };
      }
      const worker = launch(deployment);
      sessions.set(key, { headed: !!deployment.headed, worker, target: page.target });
    }
    const session = sessions.get(key);
    if (!session || !isDeepStrictEqual(session.target, page.target)) throw Error();
    if (session.switching) throw Error();
    const { worker } = session;
    if (method === "browser.close") {
      const cleanupConfirmed = await worker.stop();
      if (cleanupConfirmed && sessions.get(key) === session) {
        sessions.delete(key);
        rememberClosed(page);
      }
      return { confirmed: cleanupConfirmed, cleanupConfirmed };
    }
    if (
      method === "browser.profile.command" &&
      (request.params.op === "devtools" || request.params.op === "standalone") &&
      !session.headed
    ) {
      const deployment = workspaceConfig(page.target.projectId);
      if (!persistent(deployment))
        return { confirmed: true, rejected: true, reason: "CAPABILITY_UNAVAILABLE" };
      session.switching = true;
      try {
        // 原目标只提供可重开的地址。等原进程确认退出及释放资料锁后，才允许打开同一资料目录。
        const prepare = await worker.send({ ...request, method: "prepareInspector" });
        if (!prepare.confirmed || typeof prepare.initialUrl !== "string" || !prepare.viewport)
          return { confirmed: true, rejected: true, reason: "CONTROL_BUSY" };
        if (!(await worker.stop())) throw Error();
        const next = {
          ...request.fence,
          pageGeneration: request.fence.pageGeneration + 1,
          documentGeneration: request.fence.documentGeneration + 1,
          controlEpoch: request.fence.controlEpoch + 1,
        };
        const replacement = launch({ ...deployment, headed: true });
        session.worker = replacement;
        session.headed = true;
        const opened = await replacement
          .send({
            ...request,
            method: "browser.session.open",
            fence: next,
            params: {
              viewport: prepare.viewport as Request["params"]["viewport"],
              initialUrl: prepare.initialUrl,
              inspect: request.params.op === "devtools",
            },
          })
          .catch(() => undefined);
        if (!opened?.confirmed || opened[request.params.op] !== true) {
          if (await replacement.stop()) {
            sessions.delete(key);
            rememberClosed(page);
          }
          return { crashed: true };
        }
        return { confirmed: true, [request.params.op]: true, next };
      } finally {
        session.switching = false;
      }
    }
    const result = await worker.send(request).catch(() => ({ crashed: true }) as Result);
    if (
      result.closed ||
      result.crashed ||
      (["browser.session.open", "browser.control.take", "browser.control.release"].includes(
        method,
      ) &&
        !result.confirmed)
    ) {
      const cleanupConfirmed = await worker.stop();
      if (cleanupConfirmed && sessions.get(key) === session) {
        sessions.delete(key);
        rememberClosed(page);
      }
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
        config.authorize?.(request);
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

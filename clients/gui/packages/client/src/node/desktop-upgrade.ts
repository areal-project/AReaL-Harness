import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { executeHost, type HostClient } from "@areal/client/node";
import { executables } from "@areal/workbench/node/bundle";
const hasCode = (error: unknown, code: string) =>
  error instanceof Error && "code" in error && error.code === code;
async function digest(binary: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  return hash.digest("hex");
}

async function optionalDigest(path: string) {
  try {
    return await digest(path);
  } catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return undefined;
    throw error;
  }
}

export async function desktopBuildIdentity(binary: string, roots: string[], manifest?: string) {
  const hash = createHash("sha256").update("areal-native-desktop-v1");
  const directory = dirname(binary);
  for (const name of executables) {
    hash.update(name);
    if (name === "areal") {
      hash.update(await digest(binary));
      continue;
    }
    const packaged = join(directory, "..", "libexec", "areal", name);
    const adjacent = join(directory, name);
    hash.update((await optionalDigest(packaged)) ?? (await optionalDigest(adjacent)) ?? "absent");
  }
  if (manifest) {
    // 发行资源受应用签名封印；启动只读构建清单，开发源码仍逐文件核对。
    const value = JSON.parse(await readFile(manifest, "utf8"));
    if (value?.version !== 1 || !/^[a-f0-9]{64}$/.test(value.identity))
      throw new Error("应用构建清单无效");
    return hash.update(value.identity).digest("hex");
  }
  const files: string[] = [];
  const tokens: (string | { name: string; fileIndex: number })[] = [];
  async function collect(directory: string) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      tokens.push(entry.name);
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await collect(path);
      else if (entry.isFile()) {
        const fileIndex = files.length;
        files.push(path);
        tokens.push({ name: entry.name, fileIndex });
      } else throw new Error("应用构建包含不支持的文件");
    }
  }
  for (const root of roots) await collect(root);
  const contents: Buffer[] = [];
  const concurrency = 32;
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, files.length) }, async () => {
      while (cursor < files.length) {
        const index = cursor++;
        contents[index] = await readFile(files[index]);
      }
    }),
  );
  for (const token of tokens) {
    if (typeof token === "string") hash.update(token);
    else hash.update(contents[token.fileIndex]);
  }
  return hash.digest("hex");
}

function hostCommandEnv(home: string) {
  return {
    ...Object.fromEntries(
      ["HOME", "PATH", "TMPDIR", "LANG"].flatMap((key) =>
        process.env[key] ? [[key, process.env[key]]] : [],
      ),
    ),
    AREAL_HARNESS_HOME: home,
    AREAL_HARNESS_SERVICE_HOME: home,
  };
}
type Target = { hostId: string; generation: string };
type StopOperation = Target & { requestId: string };
type AdvanceResult =
  | {
      status: "readyToAttach";
      hostId: string;
      generation: string;
      runningBinary?: string;
      handoffId: string;
      targetDigest: string;
      targetIdentity: string;
      settledHandoff?: StopOperation | null;
    }
  | {
      status: "deferredAttach";
      hostId: string;
      generation: string;
      targetDigest: string;
      kind: "busy" | "unresolved";
      reason: string;
      hostManaged?: boolean;
      runningBinary?: string;
    }
  | { status: "decision"; reason: "activeTasks"; expectedTarget: Target }
  | { status: "decision"; reason: "offlineUnconfirmed"; handoff: StopOperation }
  | {
      status: "reconcile";
      reason: string;
      operation: StopOperation | null;
      projects: unknown[];
      updateRequestId?: string;
      stopRequestId?: string;
    };
type UpgradeCompletion = (() => Promise<void>) & {
  deferred?: boolean;
  hostManaged?: boolean;
  runningBinary?: string;
  kind?: "busy" | "unresolved";
  reason?: string;
  hostId: string;
  generation: string;
  targetDigest: string;
};
async function handoff(home: string, binary: string, action: string, input: object) {
  const deadline = action === "publish-snapshot" ? 120000 : 30000;
  const { stdout } = await executeHost(
    await realpath(binary),
    [
      "host",
      "handoff",
      action,
      "--input",
      JSON.stringify(input),
      "--deadline-ms",
      String(deadline),
      "--json",
    ],
    { env: hostCommandEnv(home), timeout: deadline + 5000, maxBuffer: 256 * 1024 },
  );
  const result = JSON.parse(stdout);
  if (result.status === "error")
    throw Object.assign(new Error(result.message), { code: result.code });
  return result;
}
export async function requireDesktopHostAttachable(client: HostClient, binary?: string) {
  const { hostId, generation, socket } = client;
  if (!client.capabilities.includes("stopStateV1") && !binary)
    throw new Error("缺少核对旧后台状态所需的程序路径");
  const reply = client.capabilities.includes("stopStateV1")
    ? await client.stopState()
    : await handoff(client.home, binary!, "inspect-attach", {
        hostId,
        generation,
      });
  if (
    !socket ||
    socket.destroyed ||
    client.socket !== socket ||
    reply.hostId !== hostId ||
    reply.generation !== generation ||
    reply.state !== "attachable"
  )
    throw Object.assign(new Error("后台停止状态尚未结算"), {
      code: reply.state === "stopping" ? "HOST_STOP_IN_PROGRESS" : "HOST_STOP_UNSETTLED",
    });
}
export async function ensureDesktopHost(
  client: HostClient,
  options: {
    home: string;
    binary: string;
    buildIdentity: string;
    closed?: () => boolean;
    confirmActiveTasks?: () => Promise<boolean>;
    allowDeferred?: boolean;
    reconcileOnly?: boolean;
    strategy?: "ifIdle" | "cancel";
    expectedTarget?: Target;
    stoppedGeneration?: Target;
    source?: import("@areal/client/protocol").Source;
  },
): Promise<UpgradeCompletion> {
  const { home, binary, closed, confirmActiveTasks, ...input } = options;
  const checkOpen = () => {
    if (closed?.()) throw new Error("应用连接已关闭，交接将在下次启动继续");
  };
  checkOpen();
  let result: AdvanceResult = await handoff(home, binary, "advance", input);
  if (result.status === "decision" && result.reason === "activeTasks" && confirmActiveTasks) {
    if (!(await confirmActiveTasks()))
      throw Object.assign(new Error("已取消后台更新"), { code: "DESKTOP_HANDOFF_CANCELED" });
    checkOpen();
    result = await handoff(home, binary, "advance", {
      ...input,
      strategy: "cancel",
      expectedTarget: result.expectedTarget,
    });
  }
  if (result.status !== "readyToAttach" && result.status !== "deferredAttach") {
    const offline = result.status === "decision" && result.reason === "offlineUnconfirmed";
    const stayStopped = result.status === "reconcile" && result.reason === "stayStopped";
    throw Object.assign(
      new Error(
        offline
          ? "旧后台已离线，交接尚未确认"
          : stayStopped
            ? "后台服务已停止，可按需重新连接"
            : `后台交接尚未完成（${result.reason}），请核对原操作`,
      ),
      {
        code: offline
          ? "DESKTOP_HANDOFF_UNCONFIRMED_OFFLINE"
          : result.reason === "activeTasks"
            ? "HOST_STOP_BLOCKED"
            : result.reason === "stopping"
              ? "HOST_STOP_IN_PROGRESS"
              : "HOST_STOP_UNSETTLED",
        handoff: "handoff" in result ? result.handoff : undefined,
        recovery: result,
      },
    );
  }
  const { hostId, generation, targetDigest } = result;
  if (result.status === "readyToAttach" && result.targetIdentity !== input.buildIdentity)
    throw new Error("后台返回的目标构建与当前应用不符");
  const handoffId = result.status === "readyToAttach" ? result.handoffId : undefined;
  const deferred = result.status === "deferredAttach";
  checkOpen();
  client.close();
  await client.connect(home);
  const checkTarget = () => {
    checkOpen();
    if (
      !client.socket ||
      client.socket.destroyed ||
      client.hostId !== hostId ||
      client.generation !== generation ||
      (!deferred && client.hello?.executableDigest !== targetDigest)
    )
      throw new Error("接入期间后台代际发生变化，请重新连接");
  };
  checkTarget();
  await requireDesktopHostAttachable(client, binary);
  return Object.assign(
    async () => {
      checkTarget();
      if (deferred) await requireDesktopHostAttachable(client, binary);
      else {
        const completion = await handoff(home, binary, "complete", {
          hostId,
          generation,
          handoffId,
        });
        if (completion.status !== "completed") throw new Error("桌面接入回执尚未确认");
      }
    },
    {
      hostId,
      generation,
      targetDigest,
      deferred,
      runningBinary: result.runningBinary,
      hostManaged: "hostManaged" in result && result.hostManaged === true,
      kind: "kind" in result ? result.kind : undefined,
      reason:
        "kind" in result
          ? result.kind === "busy"
            ? "当前后台仍有任务，新版后台将在空闲或手动更新时生效。"
            : "原交接仍待核对，已连接当前后台。"
          : undefined,
    },
  );
}
export async function inspectOfflineDesktopHandoff(home: string, options: { binary?: string }) {
  if (!options.binary) throw new Error("缺少后台程序路径");
  const r = await handoff(home, options.binary, "inspect-offline", {});
  return r.status === "decision" && r.reason === "offlineUnconfirmed" ? r.handoff : null;
}
export async function clearOfflineDesktopHandoff(
  home: string,
  expected: Target & { requestId: string },
  options: { binary: string },
) {
  const r = await handoff(home, options.binary, "clear-offline", expected);
  if (r.status !== "cleared")
    throw Object.assign(new Error("后台恢复记录已变化"), { code: "DESKTOP_HANDOFF_CHANGED" });
  return { cleared: true };
}
export async function publishDesktopSnapshot(
  home: string,
  binary: string,
): Promise<{ binary: string; buildIdentity: string }> {
  const result = await handoff(home, binary, "publish-snapshot", {});
  if (typeof result.binary !== "string" || !/^[a-f0-9]{64}$/.test(result.buildIdentity))
    throw new Error("后台快照发布回执无效");
  return { binary: result.binary, buildIdentity: result.buildIdentity };
}

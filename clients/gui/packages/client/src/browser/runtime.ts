import type { HostCommandContext, ReadTransport } from "../index.js";
import type { BrowserRuntimeStatus } from "../protocol.js";
import { record } from "../bootstrap.js";

export type RuntimeAction =
  | { action: "status" }
  | { action: "prefetch" }
  | { action: "install"; mirror?: string }
  | { action: "import"; archive: string; descriptor: string }
  | { action: "cancel"; operationId: string }
  | { action: "prune" };
export type RuntimeRequest = (
  projectId: string,
  threadId: string,
  action: RuntimeAction,
) => Promise<BrowserRuntimeStatus>;

// 只读取当前连接的结果。网络中断后由调用方刷新状态，绝不自动重发安装或清理命令。
export class BrowserRuntime {
  private connection?: ReadTransport;
  connect(connection?: ReadTransport) {
    this.connection = connection;
  }
  async request(context: Required<HostCommandContext>, input: RuntimeAction) {
    const transport = this.connection;
    if (!transport) throw Error("CAPABILITY_UNAVAILABLE");
    const { action, ...params } = input;
    if (action !== "status" && !transport.write) throw Error("FORBIDDEN");
    const result =
      action === "status"
        ? await transport.request("browser.runtime.status", {}, context)
        : await transport.write?.(
            action === "prefetch" ? "browser.runtime.install" : "browser.runtime." + action,
            action === "prefetch"
              ? { trigger: "desktopPrefetch" }
              : { ...params, userIntent: true },
            context,
            crypto.randomUUID(),
          );
    if (this.connection !== transport) throw Error("DISCONNECTED");
    if (
      !record(result) ||
      !["missing", "installing", "verified", "starting", "ready", "draining"].includes(
        String(result.phase),
      ) ||
      ![result.received, result.bytes, result.expandedBytes].every(
        (n) => Number.isSafeInteger(n) && Number(n) >= 0,
      ) ||
      typeof result.canManage !== "boolean" ||
      (result.canPrefetch !== undefined && typeof result.canPrefetch !== "boolean") ||
      typeof result.schedulePreflight !== "boolean" ||
      typeof result.restartRequired !== "boolean" ||
      !Array.isArray(result.installedVersions) ||
      !result.installedVersions.every(
        (v) =>
          record(v) &&
          typeof v.version === "string" &&
          typeof v.digest === "string" &&
          Number.isSafeInteger(v.expandedBytes),
      )
    )
      throw Error("INVALID_PARAMS");
    return { ...result, canManage: !!transport.write && result.canManage } as BrowserRuntimeStatus;
  }
}

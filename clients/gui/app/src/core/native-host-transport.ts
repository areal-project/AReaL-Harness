import { kill } from "node:process";
import { HostClient } from "@areal/client/node";
import {
  readMainOsSettings,
  type MainOsSettings,
} from "@areal/workbench/desktop-contract/library-media";
type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields =>
  !!value && typeof value === "object" && !Array.isArray(value);
// 失联本身不能证明原进程已退出。PID 被复用或没有访问权限时继续等待原回执。
export function previousHostExited(
  previous: { pid?: number } | undefined,
  successor?: { pid?: number },
) {
  const pid = previous?.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) return false;
  if (
    successor &&
    (typeof successor.pid !== "number" ||
      !Number.isSafeInteger(successor.pid) ||
      successor.pid <= 1 ||
      successor.pid === pid)
  )
    return false;
  try {
    kill(pid, 0);
    return false;
  } catch (error) {
    return record(error) && error.code === "ESRCH";
  }
}

/** 常驻订阅只接收系统事件。短连接共享原附件身份，不能跟随 Host 换代。 */
export async function createNativeHostTransport(options: {
  home: string;
  sourceId: string;
  signal?: AbortSignal;
  assertOwned?: (client: HostClient) => void;
  launch: unknown;
  environmentCredentials?: Record<string, string>;
  onNotice?: (notice: unknown) => void;
  onNetworkSettings?: (settings: MainOsSettings) => void;
  onClosed: () => void;
}) {
  const events = new HostClient({ desktopCore: true });
  const active = new Set<HostClient>();
  const early: unknown[] = [];
  let earlyBytes = 0;
  let ready = false;
  let attachment = "",
    closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    early.length = 0;
    events.close();
    for (const client of active) client.close();
    if (ready) options.onClosed();
  };
  const rpc = async (method: "desktop.core.call" | "desktop.command", params: Fields) => {
    let client: HostClient | undefined;
    try {
      // 只有发出业务请求之前的失败才能证明没有写入。
      try {
        if (closed) throw new Error("Native desktop attachment disconnected");
        client = new HostClient({ desktopCore: true });
        active.add(client);
        await client.connect(options.home);
        if (closed) throw new Error("Native desktop attachment disconnected");
        if (client.hostId !== events.hostId || client.generation !== events.generation)
          throw Object.assign(new Error("Desktop Host changed"), { code: "HOST_IDENTITY_CHANGED" });
        options.assertOwned?.(client);
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
          outcome: { kind: "noMutation" },
          submissionUnknown: false,
        });
      }
      return await client.request(method, { attachmentId: attachment, ...params });
    } finally {
      if (client) {
        active.delete(client);
        client.close();
      }
    }
  };
  try {
    options.signal?.throwIfAborted();
    options.signal?.addEventListener("abort", close, { once: true });
    await events.connect(options.home);
    options.signal?.throwIfAborted();
    options.assertOwned?.(events);
    events.desktopCoreClosed = close;
    const handleEvent = (value: unknown) => {
      if (!record(value) || value.attachmentId !== attachment || !record(value.event))
        return close();
      const frame = value.event;
      if (frame.event === "host.notice") {
        options.onNotice?.(frame.notice);
        return;
      }
      if (frame.event === "host.networkSettings") {
        const settings = readMainOsSettings(frame.settings);
        if (!settings) return close();
        options.onNetworkSettings?.(settings);
        return;
      }
      close();
    };
    events.desktopCoreEvent = (value: unknown) => {
      if (attachment) return handleEvent(value);
      earlyBytes += Buffer.byteLength(JSON.stringify(value));
      if (early.length >= 64 || earlyBytes > 8 * 1024 * 1024) return close();
      early.push(value);
    };
    const result: unknown = await events.request("desktop.core.subscribe", {
      sourceId: options.sourceId,
      options: options.launch,
      ...(options.environmentCredentials
        ? { environmentCredentials: options.environmentCredentials }
        : {}),
    });
    if (
      closed ||
      !record(result) ||
      typeof result.attachmentId !== "string" ||
      !result.attachmentId
    )
      throw new Error("Invalid native desktop attachment");
    attachment = result.attachmentId;
    if (result.networkSettings !== undefined) {
      const settings = readMainOsSettings(result.networkSettings);
      if (!settings) throw new Error("Invalid native network settings");
      options.onNetworkSettings?.(settings);
    }
    for (const event of early.splice(0)) {
      if (closed) break;
      handleEvent(event);
    }
    if (closed) throw new Error("Native desktop attachment disconnected during subscription");
    ready = true;
    return {
      hostId: events.hostId,
      generation: events.generation,
      pid: events.identity?.pid,
      call: (
        call: "workspace.resolve" | "worktree.project.add" | "resources.command",
        params: unknown,
      ) => rpc("desktop.core.call", { call, params }),
      command: (command: "manage" | "projectless", request: unknown) =>
        rpc("desktop.command", { command: { command, request } }),
      close,
      get closed() {
        return closed;
      },
    };
  } catch (error) {
    close();
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", close);
  }
}

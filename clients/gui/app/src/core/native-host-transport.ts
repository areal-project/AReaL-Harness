import { HostClient } from "@areal/client/node";
type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields =>
  !!value && typeof value === "object" && !Array.isArray(value);
const networkKeys = ["httpProxy", "httpProxyNoProxy", "httpProxyCaCertPath"] as const;
type NetworkSettings = Record<(typeof networkKeys)[number], string>;
const networkSettings = (value: unknown): value is NetworkSettings =>
  record(value) &&
  Object.keys(value).every((key) =>
    [...networkKeys, "showInMenuBar", "betaUpdates", "snapShot", "fileOpenTarget"].includes(key),
  ) &&
  (value.showInMenuBar === undefined || typeof value.showInMenuBar === "boolean") &&
  (value.betaUpdates === undefined || typeof value.betaUpdates === "boolean") &&
  (value.snapShot === undefined || record(value.snapShot)) &&
  (value.fileOpenTarget === undefined || typeof value.fileOpenTarget === "string") &&
  networkKeys.every((key) => typeof value[key] === "string" && value[key].length <= 4096);

export type DesktopCallback = {
  sourceId: string;
  projectId: string;
  guiProjectId: string;
  workspacePath: string;
  lease: string;
  coreInstanceId: string;
  coreGeneration: string;
  connectionId: string;
  method: string;
  params: unknown;
  coreRequestId: unknown;
};

/** Main只持有原生附件；Host创建的租约无需Node投影预先登记。 */
export async function createNativeHostTransport(options: {
  home: string;
  sourceId: string;
  assertOwned?: (client: HostClient) => void;
  launch: unknown;
  environmentCredentials?: Record<string, string>;
  onCallback?: (frame: DesktopCallback, signal: AbortSignal) => Promise<unknown>;
  onEvent?: (frame: Fields) => void;
  onNotice?: (notice: unknown) => void;
  onNetworkSettings?: (settings: NetworkSettings) => void;
  onClosed: () => void;
}) {
  const events = new HostClient({ desktopCore: true });
  const calls = new HostClient({ desktopCore: true });
  const replies = new HostClient({ desktopCore: true });
  const pending = new Map<
    string,
    { lease: string; coreRequestId: unknown; controller: AbortController }
  >();
  const early: unknown[] = [];
  let earlyBytes = 0;
  let attachment = "",
    closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const entry of pending.values()) entry.controller.abort();
    pending.clear();
    early.length = 0;
    events.close();
    calls.close();
    replies.close();
    options.onClosed();
  };
  try {
    await Promise.all([
      events.connect(options.home),
      calls.connect(options.home),
      replies.connect(options.home),
    ]);
    if (
      calls.hostId !== events.hostId ||
      replies.hostId !== events.hostId ||
      calls.generation !== events.generation ||
      replies.generation !== events.generation
    )
      throw new Error("Host changed during desktop attachment");
    for (const client of [events, calls, replies]) {
      options.assertOwned?.(client);
      client.desktopCoreClosed = close;
    }
    const handleEvent = (value: unknown) => {
      if (!record(value) || value.attachmentId !== attachment || !record(value.event))
        return close();
      const frame = value.event;
      if (frame.event === "host.notice") {
        options.onNotice?.(frame.notice);
        return;
      }
      if (frame.event === "host.networkSettings") {
        if (!networkSettings(frame.settings)) return close();
        options.onNetworkSettings?.(frame.settings);
        return;
      }
      if (frame.event === "core.event") {
        if (typeof frame.lease !== "string" || typeof frame.method !== "string") return close();
        for (const entry of pending.values())
          if (
            entry.lease === frame.lease &&
            (frame.method === "host/connectionClosed" ||
              (frame.method === "areal/tool/cancelled" &&
                record(frame.params) &&
                String(frame.params.requestId) === String(entry.coreRequestId)))
          )
            entry.controller.abort();
        options.onEvent?.(frame);
        return;
      }
      if (
        frame.event !== "core.callback" ||
        frame.sourceId !== options.sourceId ||
        typeof frame.requestId !== "string" ||
        ![
          "projectId",
          "guiProjectId",
          "workspacePath",
          "lease",
          "coreInstanceId",
          "coreGeneration",
          "connectionId",
          "method",
        ].every((key) => typeof frame[key] === "string" && frame[key] !== "") ||
        pending.has(frame.requestId)
      )
        return close();
      const id = frame.requestId;
      const entry = {
        lease: String(frame.lease),
        coreRequestId: frame.coreRequestId,
        controller: new AbortController(),
      };
      pending.set(id, entry);
      void Promise.resolve()
        .then(async () => {
          let response: { result: unknown } | { error: { message: string } };
          try {
            if (!options.onCallback) throw Error("Desktop tool unavailable");
            const result = await options.onCallback(
              frame as DesktopCallback,
              entry.controller.signal,
            );
            if (entry.controller.signal.aborted) throw new Error("Desktop callback owner changed");
            response = { result };
          } catch {
            response = { error: { message: "Desktop tool unavailable" } };
          }
          if (!closed)
            await replies.request("desktop.core.callback", {
              attachmentId: attachment,
              requestId: id,
              ...response,
            });
        })
        .catch(close)
        .finally(() => pending.delete(id));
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
      if (!networkSettings(result.networkSettings))
        throw new Error("Invalid native network settings");
      options.onNetworkSettings?.(result.networkSettings);
    }
    for (const event of early.splice(0)) {
      if (closed) break;
      handleEvent(event);
    }
    if (closed) throw new Error("Native desktop attachment disconnected during subscription");
    return {
      hostId: events.hostId,
      generation: events.generation,
      pid: events.identity?.pid,
      call: (call: string, params: unknown) => {
        if (closed) return Promise.reject(new Error("Native desktop attachment disconnected"));
        return calls.request("desktop.core.call", { attachmentId: attachment, call, params });
      },
      command: (command: string, request: unknown) => {
        if (closed) return Promise.reject(new Error("Native desktop attachment disconnected"));
        return calls.request("desktop.command", {
          attachmentId: attachment,
          command: { command, request },
        });
      },
      close,
      get closed() {
        return closed;
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

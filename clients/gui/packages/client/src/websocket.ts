import { browserOffers as offeredGroups } from "./browser.js";
import type { HostStatus, LoopbackHelloParams } from "./protocol.js";
import {
  readScopedV2Bootstrap,
  readHostBootstrap,
  record,
  type HostBootstrap,
} from "./bootstrap.js";
import { readScopedSettingsCapabilities, type JsonObject } from "./read-state.js";
import type {
  HostClientOptions,
  HostCommandContext,
  ReadContext,
  ReadConnectionIdentity,
} from "./index.js";

/** Host 只给代码时界面显示的原因；Host 自己写的说明原样显示。 */
const GENERIC_ERRORS = new Set([
  "Host command failed",
  "Host read failed",
  "Host read request failed",
]);
const ERROR_TEXT: Record<string, string> = {
  CAPACITY_EXCEEDED: "同时进行的工作太多，请等一会儿再试。",
  CAPABILITY_UNAVAILABLE: "部分功能暂不可用，请检查桌面应用配置后重试。",
  CORE_UNAVAILABLE: "项目暂时没有响应。你的内容已保留，请稍后重试。",
  CORE_CONNECTION_TIMEOUT: "等待项目连接超时，你的内容已保留，请稍后重试。",
  CORE_EXPLICITLY_STOPPED: "项目已手动停止，请先恢复项目后再继续。",
  CORE_INCOMPATIBLE: "项目需要更新后才能继续使用，请重新打开应用完成更新。",
  CLOUD_NOT_CONFIGURED: "尚未配置云端地址或令牌，请先前往 Cloud 设置完成配置。",
  CLOUD_AUTH_REJECTED: "云端凭据验证未通过，请检查 Cloud 设置中的地址与令牌。",
  CLOUD_SANDBOX_EXPIRED: "云端沙箱已过期或不存在，请新建云端会话。",
  CLOUD_GATEWAY_UNAVAILABLE: "云端服务暂时不可达，请检查网络后重试。",
  CLOUD_HANDSHAKE_TIMEOUT: "连接云端沙箱超时，请稍后重试。",
  CLOUD_DISCONNECTED: "云端会话尚未连接，请重新连接以读取远端历史。",
  CLOUD_CONNECTION_CLOSED: "云端连接已断开，请重新连接。",
  CLOUD_UNSUPPORTED_SESSION: "此旧版云端会话需使用原客户端打开。",
  RESYNC_REQUIRED: "状态已变化，请刷新后重试。",
  INVALID_PARAMS: "请求无效，请刷新后重试。",
  LIMIT_EXCEEDED: "内容超过大小限制。",
  COMMAND_CONFLICT: "这个操作与正在进行的操作冲突，请稍后重试。",
  TARGET_CHANGED: "目标状态已更新，请刷新后重试。",
  SUBMISSION_UNKNOWN: "操作结果尚未确认，请先刷新并核对原请求状态。",
  RESOURCE_UNAVAILABLE: "目标已不存在或不可用。",
  CONTROL_BUSY: "浏览器正忙，请稍后再试。",
  PROVIDER_LOST: "页面已失效，请关闭标签页后重新打开。",
  RESOURCE_BUSY: "会话正在切换读取方式，请重新读取。",
  PERSISTED_HISTORY_UNAVAILABLE: "保存的历史暂不可读，请恢复项目后重新读取。",
};

/**
 * 传输层失败带 clientCode 供界面选文案（renderer/src/errors/errorCopy.ts）。
 * 不用 code：带字符串 code 的错误表示 Host 明确拒绝，传输失败是“不知道是否受理”。
 */
const clientError = (clientCode: "DISCONNECTED" | "TIMEOUT", message: string) =>
  Object.assign(new Error(message), { clientCode });

function unsentCreate(error: Error) {
  return Object.assign(error, { submissionUnknown: false, transportError: error.message });
}

const MAX_HOST_FRAME_BYTES = 2 * 1024 * 1024;
const hostFrameEncoder = new TextEncoder();

function exceedsHostFrameLimit(data: string): boolean {
  // 每个 UTF-16 码元最多编为 3 字节 UTF-8；短帧免分配编码缓冲区。
  if (data.length * 3 <= MAX_HOST_FRAME_BYTES) return false;
  return hostFrameEncoder.encode(data).length > MAX_HOST_FRAME_BYTES;
}

type Pending = {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};
export async function connectWebSocket(
  options: HostClientOptions,
  current: () => boolean,
  signal: AbortSignal,
  onEvent: (event: unknown) => void,
  onClose: () => void,
  createSocket: (url: string) => WebSocket = (url) => new WebSocket(url),
  bindProtocol?: (protocol: "surface-v1" | "surface-v2") => void,
) {
  const raw = await options.bootstrap();
  const v2 = record(raw) && raw.surfaceProtocol === "surface-v2";
  const protocol = v2 ? "surface-v2" : "surface-v1";
  if (
    (v2 && !options.scopedSurface) ||
    (options.scopedProtocol && options.scopedProtocol !== protocol)
  )
    throw new Error("Scoped protocol mismatch");
  let bootstrap: HostBootstrap | undefined;
  if (v2) {
    const scoped = readScopedV2Bootstrap(raw, options.origin);
    bootstrap = { ...scoped, ticket: scoped.scopedWsTicket };
  } else {
    bootstrap = readHostBootstrap(raw);
  }
  if (!v2 && bootstrap.origin !== options.origin) throw new Error("Host origin mismatch");
  const { hostId, generation } = bootstrap;
  if (!current()) throw new Error("Connection cancelled");
  if (options.scopedSurface) bindProtocol?.(protocol);
  const socket = createSocket(bootstrap.websocketUrl);
  const desktop = bootstrap.origin === "areal-ui://app";
  const browser = desktop ? (options.browserChannel ?? options.browser) : undefined;
  const forbidden = desktop
    ? "没有权限执行此操作。请检查当前项目的访问权限和本机策略。"
    : "没有权限执行此操作。请在桌面应用的手机与网页设置里重新批准这个浏览器。";
  const browserOffers = [
    ...(browser ? offeredGroups : []),
    ...(options.browserRuntime ? ["browserRuntimeV1"] : []),
  ];
  const browserReads = new Set<string>();
  const browserWrites = new Set<string>();
  const scopedSettingsReads = new Set<string>();
  if (browser) socket.binaryType = "arraybuffer";
  let sequence = 0;
  const pending = new Map<string, Pending>();
  const timedOutOpens = new Map<string, ReadContext | undefined>();
  const close = () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(clientError("DISCONNECTED", "Host disconnected"));
    }
    pending.clear();
    timedOutOpens.clear();
    socket.close();
  };
  const request = (method: string, params: JsonObject, context?: ReadContext) =>
    new Promise<unknown>((resolve, reject) => {
      if (!current() || socket.readyState !== WebSocket.OPEN)
        return reject(clientError("DISCONNECTED", "Connection unavailable"));
      const scopedSettingsBrowserRead =
        options.scopedSurface === "settings" &&
        (method === "browser.runtime.status" || method === "browser.provider.effective") &&
        scopedSettingsReads.has(method);
      if (
        method.startsWith("browser.") &&
        !scopedSettingsBrowserRead &&
        (!browserReads.has(method) || !context?.serviceGeneration)
      )
        return reject(Error("Browser query unavailable"));
      const id = String(++sequence);
      // 与 Host 端到端预算对齐（Cloud 135s < 150s，本地 25s < 35s），
      // 且单次会话读取超时绝不拆毁整条 Host WebSocket；若迟到回复携带 subscriptionId 则主动关闭释放配额。
      const isSessionOpen =
        method === "session.open" ||
        method === "session.openPersisted" ||
        method === "session.watch";
      const isCloudRead =
        isSessionOpen &&
        typeof context?.projectId === "string" &&
        context.projectId.startsWith("cloud-session:");
      const timeoutMs = isCloudRead ? 150_000 : isSessionOpen ? 35_000 : 15_000;
      const timer = setTimeout(() => {
        pending.delete(id);
        if (isSessionOpen) {
          if (timedOutOpens.size >= 32) {
            const oldest = timedOutOpens.keys().next().value;
            if (oldest !== undefined) timedOutOpens.delete(oldest);
          }
          timedOutOpens.set(id, context);
        }
        reject(clientError("TIMEOUT", "Host read timed out"));
      }, timeoutMs);
      pending.set(id, { method, resolve, reject, timer });
      try {
        socket.send(
          JSON.stringify({
            version: 1,
            id,
            method,
            params,
            ...(context
              ? {
                  context: {
                    projectId: context.projectId,
                    ...(method.startsWith("browser.")
                      ? { gatewayGeneration: generation, grantRevision: 0 }
                      : {}),
                    ...(context.serviceGeneration
                      ? { serviceGeneration: context.serviceGeneration }
                      : {}),
                  },
                }
              : {}),
          }),
        );
      } catch {
        clearTimeout(timer);
        pending.delete(id);
        reject(clientError("DISCONNECTED", "Host send failed"));
      }
    });
  // 写请求超时不关闭连接、不重发；调用方按 commandId 查回执。
  const write = (
    method: string,
    params: JsonObject,
    context: HostCommandContext | null,
    commandId?: string,
  ) =>
    new Promise<unknown>((resolve, reject) => {
      if (!current() || socket.readyState !== WebSocket.OPEN) {
        const error = clientError("DISCONNECTED", "Connection unavailable");
        if (method === "session.create") return reject(unsentCreate(error));
        // 与配对通道一致，只在调用 send 之前报告本次停止未发出。
        if (method === "turn.stop") return reject(Object.assign(error, { code: "LOCAL_NOT_SENT" }));
        // 只证明本次请求未发出；更早的附件分块仍由上传方核对。
        return reject(
          method === "attachment.upload" || method === "session.sendDeferred"
            ? Object.assign(error, { submissionUnknown: false })
            : error,
        );
      }
      const id = String(++sequence);
      if (method.startsWith("browser.") && (!browserWrites.has(method) || !commandId))
        return reject(Error("Browser command unavailable"));
      // Cloud 沙箱首次启动或休眠唤醒耗时较长，project.activate 与 cloudSession 共用 150s 预算。
      const isCloudWrite =
        (method === "desktop.command" && params.command === "cloudSession") ||
        (method === "project.activate" &&
          typeof context?.projectId === "string" &&
          context.projectId.startsWith("cloud-session:"));
      // Host 转发 areal/context/compact 的 Core RPC 超时为 62s，客户端预留 65s 避免过早进入未知状态。
      const isCompactionWrite =
        (method === "manage.command" && params.operation === "contextCompact") ||
        (method === "desktop.command" &&
          params.command === "manage" &&
          record(params.request) &&
          params.request.operation === "contextCompact");
      // 建会要等 Host 刷新项目（最多 30 秒），给结构化错误留出返回时间。
      const timeoutMs = isCloudWrite
        ? 150_000
        : isCompactionWrite
          ? 65_000
          : method === "session.create"
            ? 45_000
            : 30_000;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(clientError("TIMEOUT", "Host command timed out"));
      }, timeoutMs);
      pending.set(id, { method, resolve, reject, timer });
      try {
        socket.send(
          JSON.stringify({
            version: 1,
            id,
            method,
            params,
            ...(context
              ? {
                  context: {
                    projectId: context.projectId,
                    ...(["project.models", "project.activate"].includes(method)
                      ? {}
                      : {
                          serviceGeneration: context.serviceGeneration,
                          gatewayGeneration: generation,
                          grantRevision: 0,
                        }),
                  },
                }
              : {}),
            ...(commandId ? { commandId } : {}),
          }),
        );
      } catch {
        clearTimeout(timer);
        pending.delete(id);
        const error = clientError("DISCONNECTED", "Host send failed");
        reject(method === "session.create" ? unsentCreate(error) : error);
      }
    });
  signal.addEventListener("abort", close, { once: true });
  const transport = { request, write, close };
  let connected = false,
    browserNegotiated = false,
    browserInteractive = false;
  let connectionIdentity: ReadConnectionIdentity | undefined;
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => {
      reject(clientError("TIMEOUT", "Host connection timed out"));
      close();
    }, 15_000);
    socket.onerror = () => {
      clearTimeout(deadline);
      bootstrap = undefined;
      reject(clientError("DISCONNECTED", "Host unavailable"));
    };
    socket.onclose = () => {
      signal.removeEventListener("abort", close);
      clearTimeout(deadline);
      bootstrap = undefined;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(clientError("DISCONNECTED", "Host disconnected"));
      }
      pending.clear();
      reject(clientError("DISCONNECTED", "Host disconnected"));
      if (connected && current()) {
        browser?.connect();
        options.browserRuntime?.connect();
        onClose();
      }
    };
    socket.onopen = () => {
      if (!current() || !bootstrap) {
        close();
        return;
      }
      const ticket = bootstrap.ticket;
      bootstrap = undefined;
      void request("hello", {
        protocolVersions: [1],
        capabilities: options.scopedSurface
          ? ["gui-read-v1", "gui-write-v1", protocol]
          : options.writes
            ? [
                "gui-read-v1",
                "gui-write-v1",
                "deferredSendV1",
                ...browserOffers,
                ...(browser
                  ? ["browserFramesV1", ...(options.browserChannel ? ["browserInteractiveV1"] : [])]
                  : []),
                "persistedHistoryV1",
                "sessionWatchPersistedV1",
                "sessionOpenAutoV1",
                "activationErrorV1",
                "conversationTextAppendV1",
              ]
            : [
                "gui-read-v1",
                ...browserOffers,
                "persistedHistoryV1",
                "sessionWatchPersistedV1",
                "sessionOpenAutoV1",
                "activationErrorV1",
                "conversationTextAppendV1",
              ],
        ticket,
        expectedGeneration: generation,
      } satisfies LoopbackHelloParams)
        .then((value) => {
          if (
            !record(value) ||
            value.hostId !== hostId ||
            value.generation !== generation ||
            !Array.isArray(value.negotiatedCapabilities) ||
            !value.negotiatedCapabilities.includes("gui-read-v1")
          )
            throw new Error("Host read contract unavailable");
          if (
            options.scopedSurface &&
            (!Array.isArray(value.capabilities) ||
              value.capabilities.length !== 1 ||
              value.capabilities[0] !== protocol ||
              !value.negotiatedCapabilities.includes("gui-write-v1"))
          )
            throw new Error("Scoped Host unavailable");
          if (typeof value.connectionId !== "string" || value.gatewayGeneration !== generation)
            throw new Error("Invalid Host connection identity");
          const writable =
            options.writes === true &&
            value.negotiatedCapabilities.includes("gui-write-v1") &&
            Array.isArray(value.writeMethods) &&
            record(value.writeLimits);
          if (browser && value.negotiatedCapabilities.includes("browserServiceV1")) {
            browserNegotiated = true;
            browserInteractive =
              writable && value.negotiatedCapabilities.includes("browserInteractiveV1");
            if (Array.isArray(value.methods))
              for (const m of value.methods)
                if (typeof m === "string" && !m.startsWith("browser.runtime.")) browserReads.add(m);
          }
          if (
            value.negotiatedCapabilities.includes("browserRuntimeV1") &&
            Array.isArray(value.methods) &&
            value.methods.includes("browser.runtime.status")
          ) {
            browserReads.add("browser.runtime.status");
          }
          // 运行时可在页面服务就绪前独立协商，写入仍须本机桌面通道和逐方法授权。
          if (browser && writable && Array.isArray(value.writeMethods)) {
            for (const m of value.writeMethods) {
              if (typeof m !== "string") continue;
              if (
                m.startsWith("browser.runtime.")
                  ? browserReads.has("browser.runtime.status")
                  : browserNegotiated
              )
                browserWrites.add(m);
            }
          }
          const methods = Array.isArray(value.methods)
            ? (value.methods as unknown[]).filter(
                (method): method is string => typeof method === "string",
              )
            : undefined;
          if (options.scopedSurface === "settings" && methods) {
            for (const m of methods) scopedSettingsReads.add(m);
          }
          const scopedSettingsCapabilities =
            options.scopedSurface === "settings"
              ? readScopedSettingsCapabilities(value.scopedSettingsCapabilities)
              : undefined;
          connectionIdentity = {
            hostId,
            hostGeneration: generation,
            connectionId: value.connectionId,
            gatewayGeneration: generation,
            deferredSendV1: writable && value.negotiatedCapabilities.includes("deferredSendV1"),
            persistedHistory: value.negotiatedCapabilities.includes("persistedHistoryV1"),
            persistedWatch: value.negotiatedCapabilities.includes("sessionWatchPersistedV1"),
            sessionOpenAuto: value.negotiatedCapabilities.includes("sessionOpenAutoV1"),
            ...(methods ? { methods } : {}),
            ...(scopedSettingsCapabilities ? { scopedSettingsCapabilities } : {}),
            ...(writable
              ? {
                  writeMethods: (value.writeMethods as unknown[]).filter(
                    (method): method is string => typeof method === "string",
                  ),
                  writeLimits: Object.fromEntries(
                    Object.entries(value.writeLimits as JsonObject).filter(
                      (entry): entry is [string, number] => typeof entry[1] === "number",
                    ),
                  ),
                }
              : {}),
          };
          clearTimeout(deadline);
          resolve();
        })
        .catch((error) => {
          clearTimeout(deadline);
          reject(error);
          close();
        });
    };
    socket.onmessage = (event) => {
      if (!current()) return;
      try {
        if (browser && event.data instanceof ArrayBuffer) {
          void browser.frame(event.data);
          return;
        }
        if (typeof event.data !== "string" || exceedsHostFrameLimit(event.data))
          throw new Error("Invalid Host frame");
        const message: unknown = JSON.parse(event.data);
        if (!record(message) || message.version !== 1) throw new Error("Invalid Host envelope");
        if (typeof message.method === "string") {
          if (
            browser &&
            (message.method === "browser.updated" || message.method === "browser.invalidated")
          ) {
            browser.event(
              message.params as
                | import("./protocol.js").BrowserUpdated
                | import("./protocol.js").BrowserInvalidated,
            );
            return;
          }
          onEvent(message.params);
          return;
        }
        const messageId = String(message.id);
        const handler = pending.get(messageId);
        if (!handler) {
          if (timedOutOpens.has(messageId)) {
            const timedOutContext = timedOutOpens.get(messageId);
            timedOutOpens.delete(messageId);
            if (
              record(message.result) &&
              typeof message.result.subscriptionId === "string" &&
              message.result.subscriptionId &&
              timedOutContext?.projectId
            ) {
              void request(
                "subscription.close",
                { subscriptionId: message.result.subscriptionId },
                {
                  projectId: timedOutContext.projectId,
                  ...(typeof message.result.serviceGeneration === "string"
                    ? { serviceGeneration: message.result.serviceGeneration }
                    : {}),
                },
              ).catch(() => {});
            }
          }
          return;
        }
        pending.delete(messageId);
        clearTimeout(handler.timer);
        if (record(message.error)) {
          const generic = message.error.message;
          const summary =
            typeof generic === "string" && generic && !GENERIC_ERRORS.has(generic)
              ? generic
              : message.error.code === "FORBIDDEN"
                ? forbidden
                : (ERROR_TEXT[String(message.error.code)] ?? "Host 操作失败");
          // message 只作原文和详情；上屏按 code 取文案（renderer 的 errors/errorCopy.ts）。
          // 被拒的方法和 Host 给的排队原因放进详情，用户不必再猜是哪里满了。
          const method = "method" in message.error ? message.error.method : handler.method;
          const reason = "reason" in message.error ? message.error.reason : undefined;
          const stage = "stage" in message.error ? message.error.stage : undefined;
          const rawDetail = "detail" in message.error ? message.error.detail : undefined;
          const diagnosticId =
            "diagnosticId" in message.error ? message.error.diagnosticId : undefined;
          const code = typeof message.error.code === "string" ? message.error.code : undefined;
          const detail = [
            summary,
            code,
            typeof stage === "string" ? stage : "",
            typeof method === "string" ? method : "",
            typeof reason === "string" ? reason : "",
            typeof rawDetail === "string" ? rawDetail : "",
            typeof diagnosticId === "string" ? `#${diagnosticId}` : "",
          ]
            .filter((part): part is string => typeof part === "string" && part !== "")
            .join(" · ");
          handler.reject(
            Object.assign(new Error(summary), message.error, { message: summary, detail }),
          );
        } else handler.resolve(message.result);
      } catch {
        close();
      }
    };
  });
  try {
    if (options.scopedSurface && connectionIdentity) {
      connected = true;
      return { transport, identity: connectionIdentity, status: undefined };
    }
    const result = await request("host.status", {});
    if (!record(result) || result.hostId !== hostId || result.generation !== generation)
      throw new Error("Host identity changed");
    const status = readStatus(result);
    connected = true;
    if (!connectionIdentity) throw new Error("Missing Host connection identity");
    if (current() && browserReads.has("browser.runtime.status")) {
      options.browserRuntime?.connect({
        request,
        close,
        ...(browser && browserWrites.has("browser.runtime.install") ? { write } : {}),
      });
    }
    if (current() && browserNegotiated)
      browser?.connect(
        { request, close, ...(connectionIdentity.writeMethods ? { write } : {}) },
        new Set([...browserReads, ...browserWrites]),
        browserInteractive,
      );
    return { transport, status, identity: connectionIdentity };
  } catch (error) {
    close();
    throw error;
  }
}
function readStatus(value: JsonObject): HostStatus {
  if (
    typeof value.state !== "string" ||
    typeof value.restartPending !== "boolean" ||
    typeof value.stopIntent !== "boolean" ||
    !Array.isArray(value.capabilities) ||
    !value.capabilities.every((v) => typeof v === "string") ||
    !Array.isArray(value.projects)
  )
    throw new Error("Invalid Host status");
  for (const project of value.projects)
    if (
      !record(project) ||
      typeof project.state !== "string" ||
      !record(project.registration) ||
      typeof project.registration.projectId !== "string"
    )
      throw new Error("Invalid Host project status");
  return value as unknown as HostStatus;
}

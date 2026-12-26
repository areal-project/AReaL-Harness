import { HostClient, type JsonObject } from "@areal/client";
import type { NativeServices, PickBrowserProject, PlatformServices } from "./services.js";
import {
  commandResponseError,
  hostPluginStoreParams,
  isDesktopSnapshot,
  isLibraryState,
  outcomeUnknown,
  pluginStoreOperation,
} from "./services.js";
export { outcomeUnknown };
import { modelServiceObserved } from "./host-auxiliary-reads.js";
import {
  cachedHostRead,
  classifyDesktopCommandRead,
  classifyWorkbenchRead,
  invalidateHostReadCache,
  invalidatedDomainsForDesktopCommand,
  invalidatedDomainsForWorkbenchWrite,
} from "./host-read-cache.js";
import { settingsNavigationGroups } from "./settings/settingsNavigation.js";

const WORKTREE_READS = new Set(["worktreeList", "worktreeOptions", "worktreeRead"]);
const SCOPED_SETTINGS_LIBRARY_KEYS = new Set([
  "preventSleep",
  "terminalFontFamily",
  "terminalInheritSystemProfile",
  "browserFullAddress",
  "browserLinkTarget",
  "browserLocalTarget",
  "busyEnter",
  "turnNotifications",
  "notificationSound",
  "permissionNotifications",
  "questionNotifications",
  "taskNotifications",
]);
const WORKTREE_WRITES = new Set([
  "worktreeSettings",
  "worktreeEnvironmentSave",
  "worktreeEnvironmentDelete",
  "worktreeCreate",
  "worktreeCancel",
  "worktreeAction",
  "worktreeDelete",
  "worktreeOpen",
]);

const MANAGE_READS = new Set([
  "task",
  "taskScheduleContext",
  "taskSchedulePreview",
  "server",
  "profile",
  "skills",
  "skill",
  "pluginComponents",
  "pluginHooks",
  "pluginMcp",
  "processes",
  "process",
  "processWait",
  "processOutput",
  "processSubmission",
  "executions",
  "execution",
  "executionWait",
  "executionTrace",
  "workgroups",
  "workgroupPolicy",
  "workgroup",
  "workgroupWait",
  "workflows",
  "workflow",
  "tasks",
  "taskInbox",
  "taskRuns",
  "taskRun",
]);

const MANAGE_WRITES = new Set([
  "taskPause",
  "taskResume",
  "taskCancel",
  "taskDelete",
  "archive",
  "unarchive",
  "planUpdate",
  "permissionsForget",
  "closeResources",
  "serverDrain",
  "serverGc",
  "executionApply",
  "executionCancel",
  "workgroupCancel",
  "pluginComponentConfigure",
  "pluginHooksConfigure",
  "pluginDevelopmentLink",
  "pluginDevelopmentUnlink",
  "processStart",
  "processWrite",
  "processResize",
  "processCloseStdin",
  "processTerminate",
  "contextCompact",
  "taskStopRun",
  "taskResumeRun",
]);

/**
 * 本机网页经 Host `desktop.command` 交给后台的桌面命令，与协议枚举一致。会话创建、发送、引导、停止与
 * 回答走 Host 写方法；窗口、系统与应用生命周期命令只在桌面窗口里有。
 */
export const DESKTOP_COMMANDS = new Set([
  "chatgpt",
  "cloud",
  "cloudSession",
  "configure",
  "connect",
  "continue",
  "dismissRecovery",
  "editMessage",
  "fork",
  "manage",
  "media",
  "prediction",
  "prepareCreator",
  "projectless",
  "queue",
  "queueEdit",
  "reconcile",
  "remoteControl",
  "resources",
  "side",
  "workspace",
]);
// 断线或未协商 turn.stop 时，写路由不接管。桌面和网页在此拒绝回退，原请求确定未发出。
function hostCommandUnavailable(name: string) {
  const failure = backendUnavailable("Host 操作入口尚未就绪，请重新连接");
  return name === "stop" ? Object.assign(failure, { outcome: { kind: "noMutation" } }) : failure;
}
/** 桌面与网页共用的 Host 工作台命令。 */
export function hostDesktopCommand(
  client: HostClient,
  failure: (name: string, params: Record<string, unknown>, error: unknown) => unknown,
  onSnapshot?: (snapshot: Record<string, unknown>) => void,
  source?: () => string | undefined,
  scopedSurface?: import("@areal/client").HostClientOptions["scopedSurface"],
): PlatformServices["command"] {
  const scopedSettings = scopedSurface === "settings";
  return async (name, params) => {
    if (!DESKTOP_COMMANDS.has(name) || !client.writable("desktop.command"))
      throw hostCommandUnavailable(name);
    if (scopedSettings) {
      const op =
        "operation" in params && typeof params.operation === "string" ? params.operation : "";
      const allowed =
        (name === "resources" && (op === "hooks" || op === "status")) ||
        ((name === "cloud" || name === "remoteControl") && op === "status") ||
        (name === "manage" && op === "inspect");
      if (!allowed) throw backendUnavailable("当前限域设置窗口不允许执行该操作");
    }
    const sourceId = source?.();
    const owner = name === "resources" || name === "prepareCreator" ? client.snapshot() : undefined;
    const requestRecord = object(params) ? params : {};
    const invalidated = invalidatedDomainsForDesktopCommand(name, requestRecord);
    if (invalidated.length) invalidateHostReadCache(client, invalidated);
    const readPolicy = classifyDesktopCommandRead(name, requestRecord);
    try {
      let value = await cachedHostRead({
        client,
        method: `desktop.command:${name}`,
        params: requestRecord,
        sourceId,
        policy: readPolicy,
        execute: () =>
          client.workbench("desktop.command", {
            ...(sourceId && { sourceId }),
            command: name,
            request: params as Parameters<HostClient["workbench"]>[1],
          }),
      });
      if (invalidated.length) invalidateHostReadCache(client, invalidated);
      if (owner?.connection === "ready") {
        const current = client.snapshot();
        if (
          current.connection !== "ready" ||
          current.identity.connectionId !== owner.identity.connectionId ||
          source?.() !== sourceId
        )
          throw Object.assign(
            commandResponseError(name, params, new Error("原资源连接已变更，请重新核对")),
            { code: "RESYNC_REQUIRED" },
          );
      }
      if (
        name === "remoteControl" &&
        "operation" in params &&
        params.operation === "pair" &&
        object(value) &&
        typeof value.payload === "string"
      ) {
        const { toDataURL } = await import("qrcode");
        value = { ...value, qr: await toDataURL(value.payload) };
      }
      if (["connect", "configure", "dismissRecovery"].includes(name) && isDesktopSnapshot(value))
        onSnapshot?.(value);
      if (name === "cloudSession") await client.refreshShell();
      if (name === "providers")
        modelServiceObserved(client, value, "recheck" in params && params.recheck === true);
      return { ok: true, value };
    } catch (error) {
      return {
        ok: false,
        error: failure(name, params as Record<string, unknown>, error),
      } as Awaited<ReturnType<PlatformServices["command"]>>;
    }
  };
}

type Run = (
  name: string,
  params: Record<string, unknown>,
) => ReturnType<PlatformServices["command"]>;
type ClosedSide = { projectId: string; threadId: string; requestId: string };

/** 窗口仅结算原 Host 连接创建的 Side，重连后不能以新连接冒充原 owner。 */
export function windowSideOwnership(
  client: HostClient,
  desktop: NativeServices | undefined,
  hostReady: () => boolean,
  run: Run,
  host: Run,
  publishClosed: (closed: ClosedSide[]) => void = () => {},
): Run {
  if (!desktop) return run;
  let connection: string | undefined;
  let settledConnection: string | undefined;
  let emptySettled = false;
  let reopening: Promise<void> | undefined;
  let openedEpoch = 0;
  let closeEpoch = 0;
  let closing = false;
  const current = () => {
    const state = client.snapshot();
    return state.connection === "ready" ? state.identity.connectionId : undefined;
  };
  desktop.onWindowClosing?.(async () => {
    const wasClosing = closing;
    closing = true;
    closeEpoch++;
    const epoch = openedEpoch;
    const original = current();
    if (!connection) {
      emptySettled = true;
      return true;
    }
    // 窗口未处于旧连接关闭结算时，重连到新连接说明旧连接已由 Host disconnect 归档，当前连接没有待清理 Side。
    if (original && connection !== original && !wasClosing && !reopening) {
      connection = undefined;
      settledConnection = undefined;
      emptySettled = true;
      return true;
    }
    if (!original || connection !== original) return false;
    try {
      const result = await client.workbench("desktop.command", {
        command: "side",
        request: { operation: "closeOwned" },
      });
      if (
        current() !== original ||
        !object(result) ||
        result.settled !== true ||
        result.connection !== original ||
        !Array.isArray(result.closed) ||
        !result.closed.every(
          (entry: unknown) =>
            object(entry) &&
            typeof entry.projectId === "string" &&
            typeof entry.threadId === "string" &&
            typeof entry.requestId === "string",
        )
      )
        return false;
      publishClosed(result.closed as ClosedSide[]);
      settledConnection = original;
      if (openedEpoch !== epoch) reopen();
      return true;
    } catch {
      return false;
    }
  });
  const reopen = () => {
    if (emptySettled) {
      emptySettled = false;
      return;
    }
    if (reopening || !settledConnection || settledConnection !== current()) return;
    const original = current();
    if (!original) return;
    const epoch = closeEpoch;
    const pending = client
      .workbench("desktop.command", {
        command: "side",
        request: { operation: "openOwned" },
      })
      .then((result) => {
        if (
          current() === original &&
          closeEpoch === epoch &&
          object(result) &&
          result.settled === true &&
          result.connection === original
        ) {
          settledConnection = undefined;
          connection = undefined;
        }
      })
      .catch(() => {})
      .finally(() => {
        if (reopening === pending) reopening = undefined;
      });
    reopening = pending;
  };
  desktop.onWindowOpened?.(() => {
    closing = false;
    openedEpoch++;
    reopen();
  });
  return (name, params) => {
    if (name === "side" && ["create", "recover", "close"].includes(String(params.operation))) {
      const active = current();
      // 旧连接的清理由 Host disconnect 负责。新连接只能从新的创建请求开始持有。
      if (
        active &&
        connection !== active &&
        params.operation === "create" &&
        !closing &&
        !reopening &&
        !emptySettled &&
        hostReady()
      ) {
        connection = active;
        settledConnection = undefined;
      }
      if (reopening && active && connection === active) {
        const original = active;
        const epoch = closeEpoch;
        return reopening.then(() => {
          if (current() !== original || closeEpoch !== epoch || settledConnection || !hostReady())
            throw new Error("Side Chat 的原连接尚未结算，请重新连接并核对。");
          if (params.operation === "create") connection ??= original;
          return host(name, params);
        });
      }
      if (
        !active ||
        !hostReady() ||
        reopening ||
        emptySettled ||
        settledConnection ||
        (connection && connection !== active)
      )
        throw new Error("Side Chat 的原连接尚未结算，请重新连接并核对。");
      if (params.operation === "create") connection ??= active;
      return host(name, params);
    }
    return run(name, params);
  };
}

export function desktopWindowCommand(
  client: HostClient,
  desktop: NativeServices | undefined,
  hostCommand: PlatformServices["command"],
  sourceId: () => string | undefined,
  publishClosed: (closed: ClosedSide[]) => void,
): Run {
  const hostReady = () => Boolean(sourceId() && client.writable("desktop.command"));
  const routed = desktop
    ? routeDesktopCommand(hostCommand as Run, hostReady)
    : (hostCommand as Run);
  const open = desktop?.openExternal ?? openInBrowser;
  return windowSideOwnership(
    client,
    desktop,
    hostReady,
    openingAuthorization(routed, open),
    hostCommand as Run,
    publishClosed,
  );
}

/**
 * 插件授权和 ChatGPT 登录返回授权页地址，由界面交给系统浏览器打开；桌面与网页同一处理。
 * 打不开 ChatGPT 登录页时取消这次登录，避免后台一直等回调。
 */
export function openingAuthorization(run: Run, open: (url: string) => Promise<void>): Run {
  return async (name, params) => {
    const result = await run(name, params);
    if (!result.ok) return result;
    const value = result.value as Record<string, unknown> | null;
    if (
      name === "manage" &&
      params.operation === "pluginAuth" &&
      params.authOperation === "start" &&
      value?.status === "pending" &&
      typeof value.authorizationUrl === "string"
    )
      await open(value.authorizationUrl);
    if (name === "chatgpt" && params.operation === "login" && typeof value?.authUrl === "string")
      try {
        await open(value.authUrl);
      } catch (error) {
        await run("chatgpt", { operation: "cancel", provider: params.provider });
        throw error;
      }
    return result;
  };
}

const ACTIVITY_MS = 5000;
const IDLE_CAP_SECONDS = 24 * 60 * 60;
export function backendUnavailable(message: string) {
  return Object.assign(new Error(message), {
    code: "CAPABILITY_UNAVAILABLE",
    submissionUnknown: false,
  });
}

function validProjectId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && new TextEncoder().encode(id).length <= 256;
}

/** 系统选择框和网页路径输入共用同一 Host 登记及回执核对。 */
export async function chooseHostProject(
  client: HostClient,
  pick: PickBrowserProject,
  sourceId?: string,
) {
  const owner = client.snapshot();
  if (owner.connection !== "ready" || !client.writable("worktree.project.add"))
    throw new Error("当前连接无法登记项目");
  const original = () => {
    const current = client.snapshot();
    if (
      current.connection !== "ready" ||
      current.identity.connectionId !== owner.identity.connectionId ||
      current.identity.hostGeneration !== owner.identity.hostGeneration ||
      current.identity.gatewayGeneration !== owner.identity.gatewayGeneration ||
      current.identity.hostId !== owner.identity.hostId
    )
      throw Object.assign(new Error("原项目登记连接已变更"), { code: "RESYNC_REQUIRED" });
  };
  return pick(async (root) => {
    original();
    let reply: unknown;
    try {
      reply = await client.workbench("worktree.project.add", {
        root,
        ...(sourceId && { sourceId }),
      });
    } catch (error) {
      original();
      // 仅从原目录的新鲜登记确认丢失的回执；明确拒绝不以已有目录冒充成功。
      if (!outcomeUnknown(error)) throw error;
      let accepted: Awaited<ReturnType<HostClient["refreshShell"]>> = null;
      try {
        accepted = await client.refreshShell();
      } catch {
        // 读回核对失败时保留原请求的不确定结果，避免覆盖原异常或重放写入。
        throw error;
      }
      original();
      const shell = client.readsSnapshot().shell;
      // 必须证明本次恢复重读的新基线确实已在原连接上被客户端接受（未被并发刷新取代），
      // 且原来源导航处于 available、目标别名非 hidden=true；
      // core/host/src/shell.rs:374-387 在来源未知/损坏时仍可能带 bindings 与空 projects。
      if (
        accepted &&
        accepted.connectionId === owner.identity.connectionId &&
        accepted.gatewayGeneration === owner.identity.gatewayGeneration &&
        shell.state === "fresh" &&
        shell.value.subscriptionId === accepted.subscriptionId &&
        sourceId
      ) {
        const { projects, navigation } = accepted.snapshot;
        const sourceNav = navigation?.find((row) => row.sourceId === sourceId);
        if (sourceNav?.state === "available") {
          const matches = projects.filter((row) => row.workspace === root);
          const bindings = sourceNav.bindings ?? [];
          const ids = new Set([
            ...matches.flatMap((row) =>
              row.alias?.sourceId === sourceId ? [row.alias.projectId] : [],
            ),
            ...bindings
              .filter((binding) => matches.some((row) => row.projectId === binding.projectId))
              .map((binding) => binding.alias),
          ]);
          const [id] = ids;
          if (ids.size === 1 && validProjectId(id) && sourceNav.projects?.[id]?.hidden !== true) {
            return id;
          }
        }
      }
      throw error;
    }
    original();
    if (!object(reply) || !validProjectId(reply.projectId)) throw new Error("项目登记结果无效");
    await client.refreshShell();
    original();
    return reply.projectId;
  });
}

/** 插件库写入由 Host 直接完成；没有回执时界面重读登记核对，不重放。 */
async function acceptedCommand(client: HostClient, method: string, payload: unknown) {
  const commandId = crypto.randomUUID();
  try {
    const result = (await client.workbench(
      method,
      payload as Parameters<HostClient["workbench"]>[1],
      commandId,
    )) as {
      commandId?: string;
      method?: string;
      admissionState?: string;
      submissionUnknown?: boolean;
      receipt?: unknown;
    } | null;
    if (
      !result ||
      result.commandId !== commandId ||
      result.method !== method ||
      result.admissionState !== "accepted" ||
      result.submissionUnknown !== false ||
      !("receipt" in result)
    )
      throw new Error("操作结果尚未确认，请刷新后核对");
    return result.receipt;
  } catch (error) {
    const unknown = outcomeUnknown(error);
    throw Object.assign(error instanceof Error ? error : new Error("操作结果尚未确认"), {
      commandId,
      submissionUnknown: unknown,
    });
  }
}

/**
 * 使用统计由 Rust Host 读取、同步与持久化，并对各窗口上报的活跃区间取并集。
 */
export function createWorkbenchRoutes(
  client: HostClient,
  desktop: NativeServices | undefined,
  events: Pick<Window, "addEventListener"> | undefined,
  document: Document | undefined,
  source: () => string | undefined,
  scopedSurface?: import("@areal/client").HostClientOptions["scopedSurface"],
): NonNullable<PlatformServices["workbench"]> {
  const terminalClients = new Map<string, HostClient>();
  events?.addEventListener("pagehide", (event) => {
    if ("persisted" in event && event.persisted) return;
    for (const terminal of terminalClients.values()) terminal.close();
    terminalClients.clear();
  });
  const scopedSettings = desktop === undefined && scopedSurface === "settings";
  const scopedWritableOp = (opId: string) => {
    const caps = client.scopedSettingsCapabilities?.();
    return Boolean(caps && caps.writableOps.includes(opId));
  };
  const withScopedSource = (payload: Record<string, unknown>): Record<string, unknown> => {
    if (!scopedSettings) return payload;
    const sourceId = source();
    return sourceId && payload.sourceId === undefined ? { ...payload, sourceId } : payload;
  };
  // 写操作不再带来源，但 Host 还没认定工作台后台时先挡住，免得落成“结果未确认”。
  const backendReady = () => {
    if (!source()) throw backendUnavailable("工作台后台尚未就绪，请稍后再试");
  };
  let lastInput = Date.now();
  for (const name of ["pointerdown", "pointermove", "keydown", "wheel"])
    events?.addEventListener(name, () => (lastInput = Date.now()), { passive: true });
  const report = () => {
    if (typeof client.writable !== "function") return;
    if (!client.writable("analytics.activity")) return;
    const focused = document
      ? document.hasFocus() && document.visibilityState === "visible"
      : false;
    const idleSeconds = Math.min(IDLE_CAP_SECONDS, Math.floor((Date.now() - lastInput) / 1000));
    void client.workbench("analytics.activity", { focused, idleSeconds }).catch(() => {});
  };
  if (events) setInterval(report, ACTIVITY_MS);
  for (const name of ["focus", "blur"]) events?.addEventListener(name, report);
  return {
    async call(name, params) {
      let route = client;
      if (name === "connectService") {
        if (desktop) {
          if (!desktop.shell) throw backendUnavailable("本机启动入口不可用");
          const { callShell } = await import("./desktop-services.js");
          await callShell(desktop.shell, "hostLifecycle", name, { operation: "start" });
        }
        await client.retry();
        if (client.snapshot().connection !== "ready")
          throw Object.assign(new Error("连接暂未恢复，正在自动重连。历史和草稿已保留。"), {
            code: "DISCONNECTED",
          });
        return { value: null };
      }
      if (name === "serviceStatus") {
        const sourceId = source();
        if (sourceId && client.writable("desktop.command"))
          return {
            value: await client.workbench("desktop.command", {
              sourceId,
              command: "resources",
              request: { operation: "status" },
            }),
          };
        const summary = (await desktop?.snapshot())?.serviceSummary;
        if (summary?.state !== "stopped") throw backendUnavailable("后台状态尚未确认");
        return {
          value: {
            connected: false,
            canStop: false,
            busy: summary.busy,
            starting: 0,
            providerUpdating: false,
            projects: [],
          },
        };
      }
      if (name === "manage" && String(params.operation).startsWith("process")) {
        if (params.guiOwned !== true) {
          const { guiOwned: _owner, ...request } = params;
          params = request;
        } else if (desktop?.getHostTicket) {
          const { projectId, threadId } = params;
          if (typeof projectId !== "string" || typeof threadId !== "string")
            throw backendUnavailable("终端工作树未确认");
          const key = JSON.stringify([projectId, threadId]);
          const ticket = desktop.getHostTicket;
          route =
            terminalClients.get(key) ??
            new HostClient({
              bootstrap: () => ticket(projectId, threadId),
              origin: "areal-ui://app",
              writes: true,
            });
          terminalClients.set(key, route);
          if (route.snapshot().connection !== "ready") await route.retry();
        }
        const method = MANAGE_READS.has(String(params.operation))
          ? "manage.read"
          : "manage.command";
        if (!route.writable(method)) throw backendUnavailable("进程服务尚未就绪");
      }
      if (name === "manage") {
        const operation = String(params.operation);
        const read = operation === "plugins" || operation === "plugin" || operation === "mcp";
        if (read || pluginStoreOperation(operation)) {
          if (scopedSettings && !read)
            throw backendUnavailable("当前限域设置窗口不允许修改插件或 MCP 配置");
          const method = read ? "plugins.read" : "plugins.command";
          if (!client.writable(method)) {
            // 默认市场同步只由 Host 提供，未协商该能力时不能转交通用桌面命令。
            if (operation === "marketplaceSyncDefault")
              throw backendUnavailable("插件库服务尚未就绪，请重新连接");
            return undefined;
          }
          const payload = withScopedSource(
            hostPluginStoreParams(params) as Record<string, unknown>,
          ) as Parameters<HostClient["workbench"]>[1];
          if (read) {
            return {
              value: await cachedHostRead({
                client,
                method,
                params: payload as Record<string, unknown>,
                sourceId: source(),
                policy: classifyWorkbenchRead(method, payload as Record<string, unknown>),
                execute: () => client.workbench(method, payload),
              }),
            };
          }
          invalidateHostReadCache(client, invalidatedDomainsForWorkbenchWrite(method));
          const receipt = await acceptedCommand(client, method, payload);
          invalidateHostReadCache(client, invalidatedDomainsForWorkbenchWrite(method));
          return { value: receipt };
        }
      }
      if (name === "tasks" && client.writable("tasks.read")) {
        return {
          value: await client.workbench(
            "tasks.read",
            params as Parameters<HostClient["workbench"]>[1],
          ),
        };
      }

      if (
        name === "workspace" ||
        name === "trajectory" ||
        name === "feedback" ||
        name === "manage" ||
        name === "providers"
      ) {
        const operation = String(params.operation);
        const domain = name === "workspace" ? "worktree" : name;
        const read =
          name === "workspace"
            ? WORKTREE_READS.has(operation)
            : name === "trajectory"
              ? operation === "status"
              : name === "providers"
                ? operation === "list"
                : name === "manage"
                  ? MANAGE_READS.has(operation)
                  : ["status", "read"].includes(operation);
        const write =
          name === "workspace"
            ? WORKTREE_WRITES.has(operation)
            : name === "trajectory"
              ? ["retry", "setEnabled"].includes(operation)
              : name === "providers"
                ? [
                    "apply",
                    "default",
                    "defaultAndApply",
                    "save",
                    "saveAndApply",
                    "remove",
                    "removeAndApply",
                    "probe",
                    "discover",
                    "authorizeStorage",
                    "resetStorage",
                  ].includes(operation)
                : name === "manage"
                  ? MANAGE_WRITES.has(operation)
                  : ["preference", "prepare", "draft", "refine", "submit", "close"].includes(
                      operation,
                    );
        if (!read && !write) return undefined;
        const method = `${domain}.${read ? "read" : "command"}`;
        if (!client.writable(method)) return undefined;
        const payload = withScopedSource(params) as NonNullable<
          Parameters<HostClient["workbench"]>[1]
        >;
        if (read) {
          const value =
            route === client
              ? await cachedHostRead({
                  client,
                  method,
                  params: payload as Record<string, unknown>,
                  sourceId: source(),
                  policy: classifyWorkbenchRead(method, payload as Record<string, unknown>),
                  execute: () => route.workbench(method, payload),
                })
              : await route.workbench(method, payload);
          if (name === "providers")
            modelServiceObserved(client, value, "recheck" in params && params.recheck === true);
          return { value };
        }
        const writeInvalidated = invalidatedDomainsForWorkbenchWrite(method);
        if (writeInvalidated.length) invalidateHostReadCache(client, writeInvalidated);
        if (scopedSettings && !scopedWritableOp(`${method}.${operation}`))
          throw backendUnavailable("当前限域设置窗口不允许执行该写操作");
        backendReady();
        // 保留领域请求 ID；Host commandId 管跨端派发，后台原 journal 管领域生命周期。
        const resetStorage = name === "providers" && operation === "resetStorage";
        const commandId =
          resetStorage && typeof params.commandId === "string"
            ? params.commandId
            : crypto.randomUUID();
        let commandPayload: NonNullable<Parameters<HostClient["workbench"]>[1]> = resetStorage
          ? { operation, expectedRevision: payload.expectedRevision }
          : payload;
        if (scopedSettings) {
          const sourceId = source();
          if (method === "worktree.command" && operation === "worktreeSettings") {
            commandPayload = {
              ...(sourceId ? { sourceId } : {}),
              operation: "worktreeSettings",
              projectId: payload.projectId,
              expectedRevision: payload.expectedRevision,
              branchPrefix: payload.branchPrefix,
            };
          } else if (
            method === "providers.command" &&
            (operation === "default" || operation === "defaultAndApply")
          ) {
            const model = object(payload.model) ? payload.model : {};
            commandPayload = {
              ...(sourceId ? { sourceId } : {}),
              operation,
              expectedRevision: payload.expectedRevision,
              model: { providerId: model.providerId, modelId: model.modelId },
            };
          } else if (method === "trajectory.command" && operation === "setEnabled") {
            commandPayload = {
              ...(sourceId ? { sourceId } : {}),
              operation: "setEnabled",
              enabled: payload.enabled,
              expectedRevision: payload.expectedRevision,
            };
          } else if (method === "trajectory.command" && operation === "retry") {
            commandPayload = {
              ...(sourceId ? { sourceId } : {}),
              operation: "retry",
            };
          }
        }
        try {
          const result = (await route.workbench(method, commandPayload, commandId)) as {
            commandId?: string;
            method?: string;
            admissionState?: string;
            submissionUnknown?: boolean;
            receipt?: unknown;
          } | null;
          if (
            !result ||
            result.commandId !== commandId ||
            result.method !== method ||
            result.admissionState !== "accepted" ||
            result.submissionUnknown !== false ||
            !("receipt" in result)
          )
            throw new Error("操作结果尚未确认，请查询原操作状态");
          if (name === "providers") modelServiceObserved(client, result.receipt);
          if (writeInvalidated.length) invalidateHostReadCache(client, writeInvalidated);
          return { value: result.receipt };
        } catch (error) {
          const unknown = outcomeUnknown(error);
          throw Object.assign(error instanceof Error ? error : new Error("操作结果尚未确认"), {
            commandId,
            ...(typeof params.requestId === "string" && { requestId: params.requestId }),
            submissionUnknown: unknown,
          });
        }
      }

      if (name === "library") {
        if (
          scopedSettings &&
          (params.operation !== "settings" ||
            !scopedWritableOp("library.command.settings") ||
            typeof params.key !== "string" ||
            !SCOPED_SETTINGS_LIBRARY_KEYS.has(params.key))
        )
          throw backendUnavailable("当前限域设置窗口不允许修改资料库");
        if (!client.writable("library.command"))
          throw backendUnavailable("资料库服务尚未就绪，请稍后再试");
        backendReady();
        const commandId = crypto.randomUUID();
        const libraryPayload = withScopedSource(params) as Parameters<HostClient["workbench"]>[1];
        // 已派发的写操作不能退回 Main 再做一次；丢失回复保留原 commandId 供查询。
        try {
          const result = (await client.workbench("library.command", libraryPayload, commandId)) as {
            commandId?: string;
            method?: string;
            admissionState?: string;
            submissionUnknown?: boolean;
            receipt?: unknown;
          } | null;
          if (
            !result ||
            result.commandId !== commandId ||
            result.method !== "library.command" ||
            result.admissionState !== "accepted" ||
            result.submissionUnknown !== false ||
            !isLibraryState(result.receipt)
          )
            throw new Error("资料库操作结果尚未确认，请刷新后核对");
          return { value: result.receipt };
        } catch (error) {
          const unknown = outcomeUnknown(error);
          throw Object.assign(
            error instanceof Error ? error : new Error("资料库操作结果尚未确认"),
            { commandId, submissionUnknown: unknown },
          );
        }
      }
      if (name !== "analytics") return undefined;
      if (scopedSettings && params.operation === "sync")
        throw backendUnavailable("当前限域设置窗口仅支持只读查看用量统计");
      const method = params.operation === "sync" ? "analytics.sync" : "analytics.read";
      if (!client.writable(method)) throw backendUnavailable("用量服务尚未就绪，请重新连接");
      return { value: await client.workbench(method, {}) };
    },
  };
}

export function hostPlatformCapabilities(
  client: HostClient,
  desktop: NativeServices | undefined,
  librarySourceId: string | undefined,
  scopedSurface?: import("@areal/client").HostClientOptions["scopedSurface"],
): PlatformServices["capabilities"] {
  if (desktop === undefined && scopedSurface === "settings") {
    const scopedSettings = client.scopedSettingsCapabilities?.();
    if (scopedSettings) {
      return {
        mutations: scopedSettings.writableOps.length > 0,
        conversationSubmit: false,
        conversationCreate: false,
        native: false,
        bots: false,
        library: scopedSettings.writableOps.includes("library.command.settings"),
        taskCatalog: false,
        taskManage: false,
        settings: scopedSettings.pages,
        scopedSettings,
      };
    }
    return {
      mutations: false,
      conversationSubmit: false,
      conversationCreate: false,
      native: false,
      bots: false,
      library: false,
      taskCatalog: false,
      taskManage: false,
      settings: ["appearance", "Labs"],
    };
  }
  const available = (method: string) => !!librarySourceId && client.writable(method);
  const commands = desktop === undefined && !!librarySourceId && client.writable("desktop.command");
  return {
    mutations: desktop !== undefined || commands,
    conversationSubmit:
      desktop !== undefined ||
      (client.writable("session.send") && client.writable("session.control")),
    conversationCreate: desktop !== undefined || client.writable("session.create"),
    native: desktop !== undefined,
    bots: client.writable("bots.read") && client.writable("bots.command"),
    library: desktop !== undefined || available("library.command"),
    ...(desktop === undefined && {
      taskCatalog: available("tasks.read"),
      taskManage: available("manage.command"),
      settings: commands
        ? settingsNavigationGroups.flatMap((group) => group.items.map((item) => item.id))
        : [
            ...(available("providers.read") ? ["providers"] : []),
            ...(available("worktree.read") ? ["Worktrees"] : []),
            ...(available("trajectory.read") ? ["trajectory"] : []),
            ...(client.writable("analytics.read") ? ["usage"] : []),
          ],
    }),
  };
}

export async function openInBrowser(url: string) {
  let target: URL;
  try {
    target = new URL(String(url));
  } catch {
    throw new Error("不支持打开该外部链接");
  }
  const host = target.hostname.toLowerCase();
  const isLoopbackHttp =
    target.protocol === "http:" &&
    (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1");
  if (target.username || target.password || (target.protocol !== "https:" && !isLoopbackHttp)) {
    throw new Error("仅允许打开 HTTPS 或本机回环链接");
  }
  if (!window.open(target.toString(), "_blank", "noopener,noreferrer")) {
    throw new Error("浏览器拦截了新窗口");
  }
}

/** 原生操作由具名入口处理，未就绪的业务请求在派发前拒绝。 */
function routeDesktopCommand(hostCommand: Run, hostReady: () => boolean): Run {
  return async (name, params) => {
    if (!DESKTOP_COMMANDS.has(name)) throw hostCommandUnavailable(name);
    if (!hostReady())
      return {
        ok: false,
        error: backendUnavailable("桌面后台尚未就绪，请稍后再试"),
      };
    return hostCommand(name, params);
  };
}

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** 桌面契约已经验证请求；JSON 往返仅移除 UI 可选字段中的 undefined。 */
export function jsonObject(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value));
}

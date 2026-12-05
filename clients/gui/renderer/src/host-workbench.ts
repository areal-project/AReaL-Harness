import type { HostClient, JsonObject } from "@areal/client";
import type { NativeServices, PickBrowserProject, PlatformServices } from "./services.js";
import { hostPluginStoreParams, isLibraryState, pluginStoreOperation } from "./services.js";
import { modelServiceObserved } from "./host-auxiliary-reads.js";
import { settingsNavigationGroups } from "./settings/settingsNavigation.js";

const WORKTREE_READS = new Set(["worktreeList", "worktreeOptions", "worktreeRead"]);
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
  "taskUpdate",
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
  "taskRunNow",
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
  "recovery",
  "reconcile",
  "remoteControl",
  "resources",
  "side",
  "workspace",
]);
/** 本机网页的桌面命令通道；返回 undefined 表示该命令只能在桌面窗口里执行。 */
export function hostDesktopCommand(
  client: HostClient,
  failure: (name: string, params: Record<string, unknown>, error: unknown) => unknown,
  onSnapshot?: (snapshot: Record<string, unknown>) => void,
): PlatformServices["command"] {
  return async (name, params) => {
    if (!DESKTOP_COMMANDS.has(name) || !client.writable("desktop.command"))
      throw new Error("此功能需要桌面应用");
    try {
      let value = await client.workbench("desktop.command", {
        command: name,
        request: params as Parameters<HostClient["workbench"]>[1],
      });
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
      if (
        value &&
        typeof value === "object" &&
        "projects" in value &&
        Array.isArray((value as { projects?: unknown }).projects)
      ) {
        onSnapshot?.(value as Record<string, unknown>);
      }
      if (name === "cloudSession") await client.refreshShell();
      if (name === "providers") modelServiceObserved(client, value);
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
  const current = () => {
    const state = client.snapshot();
    return state.connection === "ready" ? state.identity.connectionId : undefined;
  };
  desktop.onWindowClosing?.(async () => {
    closeEpoch++;
    const epoch = openedEpoch;
    const original = current();
    if (!connection) {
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
    openedEpoch++;
    reopen();
  });
  return (name, params) => {
    if (name === "side" && ["create", "recover", "close"].includes(String(params.operation))) {
      const active = current();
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
  const routed = routeDesktopCommand(desktop, hostCommand, hostReady);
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
/** 服务没起来或方法未开放时退回桌面原路径；其它错误照常报给界面。 */
const FALLBACK = new Set(["CAPABILITY_UNAVAILABLE", "methodNotFound", "FORBIDDEN"]);
/** Host 明确未受理（服务没起来、方法未开放、无权限），可以安全改走桌面原路径。 */
export function declinedCode(code: unknown) {
  return FALLBACK.has(String(code));
}

function backendUnavailable(message: string) {
  return Object.assign(new Error(message), {
    code: "CAPABILITY_UNAVAILABLE",
    submissionUnknown: false,
  });
}

/**
 * 写操作失败后是否“不知道有没有执行”。Host 回了错误码就是明确的结论，按它给的标记算；
 * 只有回复没回来（断连、超时，没有错误码）才是未知。
 */
export function outcomeUnknown(error: unknown) {
  if (!error || typeof error !== "object") return true;
  const failure = error as { submissionUnknown?: unknown; code?: unknown };
  if (typeof failure.submissionUnknown === "boolean") return failure.submissionUnknown;
  return typeof failure.code !== "string" || failure.code === "SUBMISSION_UNKNOWN";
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
      await client.refreshShell();
      original();
      const shell = client.readsSnapshot().shell;
      if (shell.state === "fresh" && sourceId) {
        const { projects, navigation } = shell.value.snapshot;
        const matches = projects.filter((row) => row.workspace === root);
        const bindings = navigation?.find((row) => row.sourceId === sourceId)?.bindings ?? [];
        const ids = new Set([
          ...matches.flatMap((row) =>
            row.alias?.sourceId === sourceId ? [row.alias.projectId] : [],
          ),
          ...bindings
            .filter((binding) => matches.some((row) => row.projectId === binding.projectId))
            .map((binding) => binding.alias),
        ]);
        const [id] = ids;
        if (ids.size === 1 && /^[a-f0-9]{24}$/.test(id)) return id;
      }
      throw error;
    }
    original();
    if (
      !object(reply) ||
      typeof reply.projectId !== "string" ||
      !/^[a-f0-9]{24}$/.test(reply.projectId)
    )
      throw new Error("项目登记结果无效");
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
): NonNullable<PlatformServices["workbench"]> {
  // 写操作不再带来源，但 Host 还没认定工作台后台时先挡住，免得落成“结果未确认”。
  const backendReady = () => {
    if (!source()) throw backendUnavailable("工作台后台尚未就绪，请稍后再试");
  };
  let lastInput = Date.now();
  for (const name of ["pointerdown", "pointermove", "keydown", "wheel"])
    events?.addEventListener(name, () => (lastInput = Date.now()), { passive: true });
  const report = () => {
    if (!client.writable("analytics.activity")) return;
    const focused = document
      ? document.hasFocus() && document.visibilityState === "visible"
      : false;
    const idleSeconds = Math.min(IDLE_CAP_SECONDS, Math.floor((Date.now() - lastInput) / 1000));
    void client.workbench("analytics.activity", { focused, idleSeconds }).catch(() => {});
  };
  setInterval(report, ACTIVITY_MS);
  for (const name of ["focus", "blur"]) events?.addEventListener(name, report);
  return {
    async call(name, params) {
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
        if (desktop && (params.guiOwned === true || typeof params.id === "string")) {
          if (!desktop.shell) throw backendUnavailable("原窗口终端入口不可用");
          const { callShell } = await import("./desktop-services.js");
          if (
            params.guiOwned === true ||
            (typeof params.id === "string" &&
              (await callShell(desktop.shell, "terminalProcess", name, {
                operation: "owns",
                id: params.id,
              })))
          )
            return { value: await callShell(desktop.shell, "terminalProcess", name, params) };
        }
        const { guiOwned: _owner, ...request } = params;
        params = request;
        if (params.operation === "processSubmission") {
          const sourceId = source();
          if (!sourceId) throw backendUnavailable("工作台后台尚未就绪");
          return {
            value: await client.workbench("desktop.command", {
              sourceId,
              command: "manage",
              request: jsonObject(params),
            }),
          };
        }
        const method = MANAGE_READS.has(String(params.operation))
          ? "manage.read"
          : "manage.command";
        if (!client.writable(method)) throw backendUnavailable("进程服务尚未就绪");
      }
      if (name === "manage") {
        const operation = String(params.operation);
        const read = operation === "plugins" || operation === "plugin" || operation === "mcp";
        if (read || pluginStoreOperation(operation)) {
          const method = read ? "plugins.read" : "plugins.command";
          if (!client.writable(method)) return undefined;
          const payload = hostPluginStoreParams(params) as Parameters<HostClient["workbench"]>[1];
          if (read) return { value: await client.workbench(method, payload) };
          return { value: await acceptedCommand(client, method, payload) };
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
        const payload = params as NonNullable<Parameters<HostClient["workbench"]>[1]>;
        if (read) {
          const value = await client.workbench(method, payload);
          if (name === "providers") modelServiceObserved(client, value);
          return { value };
        }
        backendReady();
        // 保留领域请求 ID；Host commandId 管跨端派发，后台原 journal 管领域生命周期。
        const resetStorage = name === "providers" && operation === "resetStorage";
        const commandId =
          resetStorage && typeof params.commandId === "string"
            ? params.commandId
            : crypto.randomUUID();
        const commandPayload = resetStorage
          ? { operation, expectedRevision: payload.expectedRevision }
          : payload;
        try {
          const result = (await client.workbench(method, commandPayload, commandId)) as {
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
          return { value: result.receipt };
        } catch (error) {
          const unknown = outcomeUnknown(error);
          throw Object.assign(error instanceof Error ? error : new Error("操作结果尚未确认"), {
            commandId,
            submissionUnknown: unknown,
          });
        }
      }

      if (name === "library") {
        if (!client.writable("library.command"))
          throw backendUnavailable("资料库服务尚未就绪，请稍后再试");
        backendReady();
        const commandId = crypto.randomUUID();
        // 已派发的写操作不能退回 Main 再做一次；丢失回复保留原 commandId 供查询。
        try {
          const result = (await client.workbench(
            "library.command",
            params as Parameters<HostClient["workbench"]>[1],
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
      const method = params.operation === "sync" ? "analytics.sync" : "analytics.read";
      if (!client.writable(method)) throw backendUnavailable("用量服务尚未就绪，请重新连接");
      return { value: await client.workbench(method) };
    },
  };
}

export function hostPlatformCapabilities(
  client: HostClient,
  desktop: NativeServices | undefined,
  librarySourceId: string | undefined,
): PlatformServices["capabilities"] {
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

const HOST_ONLY_DESKTOP_COMMANDS = new Set([
  "cloud",
  "cloudSession",
  "chatgpt",
  "configure",
  "continue",
  "dismissRecovery",
  "editMessage",
  "fork",
  "manage",
  "media",
  "prediction",
  "queue",
  "queueEdit",
  "reconcile",
  "recovery",
  "remoteControl",
  "side",
  "stop",
  "workspace",
]);

/**
 * 桌面与网页同走 Host 的后台命令；只有 Main 加了本机行为的、或资料库来源未就绪时仍走 Main。
 * 过渡：到 0.2.0 删（来源去掉、Main 附加行为迁走后整条走 Host）
 */
export function routeDesktopCommand(
  desktop: Pick<PlatformServices, "command"> | undefined,
  hostCommand: unknown,
  hostReady: () => boolean,
): Run {
  if (!desktop) return hostCommand as Run;
  const native = desktop.command as Run;
  return async (name, params) => {
    // 这些域只接受各自的 Host 方法，桌面 IPC 不再承接旧别名。
    if (
      [
        "library",
        "trajectory",
        "feedback",
        "analytics",
        "tasks",
        "providers",
        "open",
        "list",
        "history",
      ].includes(name)
    )
      throw backendUnavailable("Host 操作入口尚未就绪，请重新连接");
    if (!DESKTOP_COMMANDS.has(name)) return native(name, params);
    if (HOST_ONLY_DESKTOP_COMMANDS.has(name)) {
      if (!hostReady())
        return {
          ok: false,
          error: { code: "CAPABILITY_UNAVAILABLE", message: "桌面后台尚未就绪，请稍后再试" },
        } as Awaited<ReturnType<Run>>;
      return (hostCommand as Run)(name, params);
    }
    if (!hostReady()) return native(name, params);
    const result = await (hostCommand as Run)(name, params);
    // 窗口刚打开时 Main 可能还没把后台交给 Host；Host 明确拒绝（未受理）时走 Main，Main 会等后台就绪。
    return !result.ok && declinedCode(result.error.code) ? native(name, params) : result;
  };
}

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** 桌面契约已经验证请求；JSON 往返仅移除 UI 可选字段中的 undefined。 */
export function jsonObject(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value));
}

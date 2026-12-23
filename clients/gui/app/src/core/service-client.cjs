// @ts-check
"use strict";
const { commandSemantics, desktopError } = require("@areal/workbench/desktop-contract");
const { startupTrace } = require("@areal/workbench/node/startup-timing");
const timers = require("node:timers");
const { randomUUID } = require("node:crypto");
const { join, resolve, sep } = require("node:path");
const { lstat, mkdir, readdir, realpath, rename, stat } = require("node:fs/promises");
const {
  DesktopHostOwner,
  HostClient,
  executeHost,
  hostLifecycle,
  hostEnvironment,
} = require("@areal/client/node");
/** @type {typeof import("./native-host-transport")} */
const {
  NativeTerminalOwners,
  createNativeHostTransport,
  createNativeShellTransport,
} = require("./generated/native-host-transport.cjs");
const {
  readGuiProcesses,
  readGuiThreadIdentity,
  readGuiProcessResponse,
} = require("./gui-resource-contract.cjs");
const { checkHostPrerequisites } = require("./host-prerequisites.cjs");
// 仅限安装前的只读探测。已提交的停机操作必须按原请求核实，不能用超时作离线授权。
/** @template T @param {Promise<T>} read */
async function installRead(read) {
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  /** @type {Promise<never>} */
  const timeout = new Promise((_, reject) => {
    timer = timers.setTimeout(
      () => reject(Object.assign(new Error("Host unavailable"), { code: "ETIMEDOUT" })),
      4000,
    );
  });
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
/** @param {string} path */
async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (record(error) && error.code === "ENOENT") return false;
    throw error;
  }
}
/** @param {unknown} error */
function canRetryConnection(error) {
  const failure = desktopError(error);
  return (
    failure.submissionUnknown !== true &&
    (["SERVICE_NOT_READY", "DISCONNECTED", "CAPABILITY_UNAVAILABLE"].some(
      (code) => code === failure.code,
    ) ||
      (failure.code === "TIMEOUT" && failure.recovery?.kind === "retryRead"))
  );
}
/** @param {{pid?:number}|undefined} previousTarget @param {{pid?:number}} transport */
function previousHostExited(previousTarget, transport) {
  const previousPid = previousTarget?.pid;
  const transportPid = transport.pid;
  if (typeof previousPid !== "number" || !Number.isSafeInteger(previousPid) || previousPid <= 1)
    return false;
  if (
    typeof transportPid !== "number" ||
    !Number.isSafeInteger(transportPid) ||
    transportPid <= 1 ||
    previousPid === transportPid
  )
    return false;
  try {
    process.kill(previousPid, 0);
    return false;
  } catch (error) {
    if (desktopError(error).code === "ESRCH") return true;
    return false;
  }
}
/** @typedef {import('./host-quit.cjs').Notify} Notify */
/** @typedef {{projectId:string,threadId:string,id:string,epoch:object}} GuiTerminal */
/** @typedef {import('@areal/client/node').LifecycleReply} LifecycleReply */
/** @typedef {import('@areal/workbench/desktop-contract/shared').LifecycleViewOperation} ViewOperation */
/** @typedef {{stopped:boolean,operation:ViewOperation}} HostLifecycleResult */
/** @typedef {Pick<import('@areal/client/node').HostTarget,'home'|'hostId'|'generation'>} Target */
/** @typedef {Omit<Partial<ReturnType<typeof import('./service-config.cjs').serviceOptions>>,'home'> & {home:string,configHome?:string,canStartHost?:()=>boolean,showMessageBox?:Notify,app:Pick<Electron.App,'getPath'> & Partial<Pick<Electron.App,'isPackaged'|'getAppPath'>>,onChange?:()=>void,onConnected?:(backend:SharedCoreBackend)=>void,onNotification?:(value:unknown)=>void,prerequisiteCheck?:typeof checkHostPrerequisites}} SharedBackendOptions */
class SharedCoreBackend {
  /** @param {SharedBackendOptions} options */
  constructor({
    app,
    onChange = () => {},
    onNotification,
    prerequisiteCheck = checkHostPrerequisites,
    canStartHost,
    showMessageBox,
    ...options
  }) {
    /** @type {Promise<void>|null|undefined} */
    this.connecting = undefined;
    /** @type {NodeJS.Timeout|null|undefined} */
    this.reconnectTimer = undefined;
    /** @type {number|undefined} */
    this.reconnectAttempts = undefined;
    /** @type {boolean|undefined} */
    this.reconnectBlocked = undefined;
    /** @type {{hostId:string,generation:string}|undefined} */
    this.verifiedDesktopHost = undefined;
    /** @type {boolean|undefined} */
    this.disposed = undefined;
    /** @type {string|undefined} */
    this.identity = undefined;
    /** @type {string|null|undefined} */
    this.lifecycleError = undefined;
    /** @type {Promise<void>|undefined} */
    this.shutdownPromise = undefined;
    /** @type {Awaited<ReturnType<typeof createNativeHostTransport>>|undefined} */
    this.nativeHost = undefined;
    /** @type {Awaited<ReturnType<typeof createNativeShellTransport>>|undefined} */
    this.nativeShell = undefined;
    /** @type {ReturnType<typeof createNativeHostTransport>|undefined} */
    this.nativeHostConnecting = undefined;
    /** @type {object|undefined} */
    this.nativeHostEpoch = undefined;
    /** @type {string|undefined} */
    this.nativeHostGeneration = undefined;
    /** @type {string|undefined} */
    this.nativeHostSource = undefined;
    /** @type {Record<string,unknown>} */
    this.nativeNetworkSettings = {};
    this.nativeNetworkSettingsVerified = false;
    this.libraryAvailable = false;
    this.prerequisiteCheck = prerequisiteCheck;
    this.onNotification = onNotification;
    /** @type {Notify} */
    this.showMessageBox =
      showMessageBox ??
      ((messageOptions) => require("electron").dialog.showMessageBox(messageOptions));
    this.app = app;
    this.options = options;
    this.desktopOwner = new DesktopHostOwner(options.applicationOwner?.appRunId, canStartHost);
    this.home = options.home;
    this.onChange = onChange;
    /** @type {import("@areal/workbench/desktop-contract/shared").DesktopSnapshot} */
    this.value = {
      library: {
        projects: {},
        threads: {},
        projectOrder: [],
        settings: {},
        sections: [],
        sidebarThreadOrder: [],
        sidebarRevision: 0,
      },
      projects: [],
    };
    /** @type {{connected:boolean,busy?:boolean}} */
    this.status = { connected: false };
    /** @type {{state:string,stage?:string,code?:string,message?:string,recovery?:string,prerequisite?:unknown}} */
    this.connectionState = { state: "connecting" };
    /** @type {string|undefined} */
    this.startupStage = undefined;
    this.revision = 0;
    this.lifecycleAbort = new AbortController();
    this.recoveringTransport = false;
    this.restarting = false;
    /** @type {{version:string,digest:string,target:import("@areal/client/node").HostTarget}|undefined} */
    this.runtimeUpdate = undefined;
    /** @type {Set<Promise<void>>} */
    this.handoffs = new Set();
    this.initializing = false;
    /** @type {Promise<void>|undefined} */
    this.archiving = undefined;
    /** @type {import("node:fs").Stats|undefined} */
    this.pendingGuiHome = undefined;
    /** @type {Map<string,GuiTerminal>} */
    this.guiTerminals = new Map();
    this.terminalConnections = NativeTerminalOwners.forOwner(this);
    /** @type {Set<Promise<unknown>>} */
    this.guiTerminalStarts = new Set();
    // 只保留界面投影与本次连接资源。跨进程恢复始终查询 Rust 持有的原意图。
    /** @type {Map<string, LifecycleReply>} */
    this.lifecycleViews = new Map();
    /** @type {Map<string,{workspace:string,projectName?:string,hidden?:boolean}>} */
    this.shellProjects = new Map();
    /** @type {string[]} */
    this.unavailableWorkspaceIds = [];
    /** @type {Map<string,InstanceType<typeof NativeTerminalOwners>>} */
    this.hostStopResources = new Map();
    /** @type {Promise<HostLifecycleResult>|undefined} */
    this.hostStopInFlight = undefined;
  }
  get saved() {
    return this.value.projects;
  }
  /** @param {string} method @param {Record<string,unknown>} params @returns {Promise<unknown>} */
  async nativeHostCall(method, params) {
    const epoch = this.nativeHostEpoch;
    const transport = this.nativeHost ?? (await this.nativeHostConnecting);
    if (!epoch || this.nativeHostEpoch !== epoch || !transport || transport.closed)
      throw new Error("Native host attachment unavailable");
    return transport.call(method, params);
  }

  closeNativeHost() {
    this.verifiedDesktopHost = undefined;
    this.nativeHostEpoch = undefined;
    this.nativeHostSource = undefined;
    this.nativeNetworkSettings = {};
    this.nativeNetworkSettingsVerified = false;
    this.libraryAvailable = false;
    const original = this.nativeHost;
    this.nativeHost = undefined;
    this.nativeHostConnecting = undefined;
    this.nativeShell?.close();
    this.nativeShell = undefined;
    original?.close();
  }
  /**
   * @param {InstanceType<typeof import('@areal/client/gui-source').GuiSourceSession>} source
   * @param {Record<string,unknown>} options
   * @param {import('@areal/client/node').HostTarget|undefined} previousTarget
   */
  async connectNativeHost(source, options, previousTarget) {
    const previousGeneration = this.nativeHostGeneration;
    const originalTarget = previousTarget ?? this.desktopOwner.target;
    this.closeNativeHost();
    const epoch = {};
    this.nativeHostEpoch = epoch;
    this.nativeHostSource = source.sourceId;
    this.nativeHostConnecting = createNativeHostTransport({
      home: source.home,
      assertOwned: (client) => this.desktopOwner.assertOwned(client),
      sourceId: source.sourceId,
      launch: { ...options, applicationOwner: undefined },
      environmentCredentials: source.environmentCredentials,
      onNotice: (notice) => {
        if (this.nativeHostEpoch === epoch && this.status.connected) this.onNotification?.(notice);
      },
      onNetworkSettings: (settings) => {
        if (this.nativeHostEpoch !== epoch || this.disposed) return;
        this.nativeNetworkSettings = settings;
        this.nativeNetworkSettingsVerified = true;
        this.onChange();
      },
      onClosed: () => {
        if (this.nativeHostEpoch !== epoch || this.disposed) return;
        this.disconnected();
      },
    });
    const transport = await this.nativeHostConnecting;
    if (this.disposed || this.nativeHostEpoch !== epoch) {
      transport.close();
      throw new Error("Native host attachment changed");
    }
    this.nativeHost = transport;
    this.nativeHostConnecting = undefined;
    if (
      previousGeneration &&
      previousGeneration !== transport.generation &&
      this.guiTerminals.size
    ) {
      if (!previousHostExited(originalTarget, transport)) {
        throw Object.assign(new Error("旧 Host 代际退出未确认，拒绝清理 GUI 终端"), {
          code: "LIFECYCLE_INCOMPLETE",
        });
      }
      this.guiTerminals.clear();
    } else if (previousGeneration === transport.generation) {
      // 同一 Host 代际的瞬态重连保留终端句柄，但绑定到新传输 epoch。
      for (const terminal of this.guiTerminals.values()) terminal.epoch = epoch;
    }
    if (this.terminalConnections.closed)
      this.terminalConnections = NativeTerminalOwners.forOwner(this);
    this.nativeHostGeneration = transport.generation;
  }
  /** @param {{home:string,sourceId:string}} source */
  async connectNativeShell(source) {
    const epoch = this.nativeHostEpoch;
    const transport = this.nativeHost;
    if (!epoch || !transport || !this.options.guiProfile)
      throw new Error("Native source attachment unavailable");
    const shell = await createNativeShellTransport({
      home: source.home,
      profile: this.options.guiProfile,
      hostId: transport.hostId,
      generation: transport.generation,
      onShell: (value) => this.acceptNativeShell(value, source.sourceId, epoch),
      onClosed: () => {
        if (this.nativeHostEpoch === epoch && !this.disposed) this.disconnected();
      },
    });
    if (this.nativeHostEpoch !== epoch || this.disposed) {
      shell.close();
      throw new Error("Original native source changed");
    }
    this.nativeShell = shell;
    // 仅在连接时异步检查登记目录。停止的项目也可有完整历史，不能用运行状态推断目录存在。
    const unavailable = await Promise.all(
      [...this.shellProjects].map(async ([id, { workspace }]) =>
        (await stat(workspace).catch(() => undefined))?.isDirectory() ? [] : [id],
      ),
    );
    if (this.nativeHostEpoch !== epoch || this.disposed || this.nativeShell !== shell)
      throw new Error("Original native source changed");
    const unavailableIds = new Set(unavailable.flat());
    for (const project of this.value.projects) {
      if (typeof project.hostProjectId === "string" && unavailableIds.has(project.hostProjectId))
        unavailableIds.add(project.id);
    }
    this.unavailableWorkspaceIds = [...unavailableIds];
    this.verifiedDesktopHost = { hostId: transport.hostId, generation: transport.generation };
    this.identity = `${transport.hostId}:${transport.generation}`;
  }
  /** @param {import('@areal/client').ShellView} shell @param {string} sourceId @param {object} epoch */
  acceptNativeShell(shell, sourceId, epoch) {
    if (this.disposed || this.nativeHostEpoch !== epoch || this.nativeHostSource !== sourceId)
      return;
    const navigation = shell.navigation.find((source) => source.sourceId === sourceId);
    if (!navigation) throw new Error("Original native GUI navigation unavailable");
    this.libraryAvailable = navigation.state === "available";
    this.shellProjects.clear();
    const bindings = new Map(navigation.bindings.map((item) => [item.projectId, item]));
    for (const project of shell.projects) {
      if (project.kind === "cloud" || project.projectId.startsWith("cloud-session:")) continue;
      const alias = bindings.get(project.projectId)?.alias;
      const metadata =
        alias && navigation.state === "available" ? navigation.projects[alias] : undefined;
      this.shellProjects.set(project.projectId, {
        workspace: project.workspace,
        projectName: metadata?.title || project.workspace.split(/[\\/]/).filter(Boolean).at(-1),
        hidden: metadata?.hidden === true,
      });
    }
    this.value = {
      library:
        navigation.state === "available"
          ? {
              projects: navigation.projects,
              threads: navigation.threads,
              projectOrder: navigation.projectOrder,
              settings: navigation.settings,
              sections: navigation.sections,
              sidebarThreadOrder: navigation.sidebarThreadOrder,
              sidebarRevision: navigation.sidebarRevision,
            }
          : this.value.library,
      projects: shell.projects.flatMap((project) => {
        const binding = bindings.get(project.projectId);
        if (!binding) return [];
        return [
          {
            id: binding.alias,
            hostProjectId: project.projectId,
            root: project.workspace,
            state: null,
            summaries: project.summaries.items,
            projectless: binding.projectless,
            ...(binding.logicalProjectId ? { logicalProjectId: binding.logicalProjectId } : {}),
          },
        ];
      }),
    };
    this.onChange();
  }
  /** @param {string|undefined} stage */
  setStartupStage(stage) {
    if (this.startupStage === stage) return;
    this.startupStage = stage;
    this.onChange();
  }
  snapshot() {
    const desktopCapabilities = {
      currentCommands: this.status.connected === true && this.nativeHost?.closed === false,
    };
    const baseConnection =
      this.initializing && this.connectionState.state === "ready"
        ? { state: "connecting" }
        : this.connectionState;
    const connection =
      baseConnection.state === "connecting" && this.startupStage
        ? { ...baseConnection, stage: this.startupStage }
        : baseConnection;
    return {
      ...this.value,
      verifiedDesktopHost: this.verifiedDesktopHost,
      unavailableWorkspaceIds: this.unavailableWorkspaceIds,
      library: {
        ...this.value.library,
        settings: { ...this.value.library.settings, ...this.nativeNetworkSettings },
      },
      networkSettingsVerified: this.nativeNetworkSettingsVerified && this.libraryAvailable,
      desktopCapabilities,
      serviceSummary: {
        state: this.status.connected ? "running" : this.serviceExited ? "stopped" : "unknown",
        busy: this.status.busy === true,
      },
      projects: this.value.projects.map((project) => ({ ...project, desktopCapabilities })),
      lifecycle: this.lifecycleProjection(),
      revision: ++this.revision,
      connection,
    };
  }
  disconnected() {
    this.verifiedDesktopHost = undefined;
    this.closeNativeHost();
    this.terminalConnections.close();
    const message = "后台服务已断开，请重新连接";
    this.connectionState = { state: "unavailable", message };
    this.status = { ...this.status, connected: false };
    this.value = {
      ...this.value,
      projects: this.value.projects.map((p) => ({
        ...p,
        error: message,
        state: p.state ? { ...p.state, connected: false, error: message } : null,
      })),
    };
    this.scheduleReconnect();
    this.onChange();
  }
  clearReconnect() {
    clearTimeout(this.reconnectTimer ?? undefined);
    this.reconnectTimer = null;
  }
  canReconnect() {
    return (
      !this.disposed &&
      !this.reconnectBlocked &&
      !this.recoveringTransport &&
      !this.hostStopInFlight &&
      !this.restarting &&
      !this.lifecyclePending &&
      !this.status.connected &&
      !this.serviceExited
    );
  }
  scheduleReconnect() {
    if (!this.identity || !this.canReconnect()) return;
    // 已排队的恢复仍是等待；重复断线通知不能把它重新投影成故障。
    this.connectionState = { state: "connecting" };
    if (this.reconnectTimer) return;
    const delay = Math.min(30000, 500 * 2 ** Math.min(this.reconnectAttempts ?? 0, 6));
    this.reconnectAttempts = (this.reconnectAttempts ?? 0) + 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.canReconnect()) return;
      // 每次实际断线只发起一次恢复，避免重试计时器反复派生 CLI。
      if (this.connecting) return;
      this.recoveringTransport = true;
      void this.init({ automatic: true })
        .catch(
          /** @param {unknown} error */ (error) => {
            this.reconnectBlocked = true;
            if (this.connectionState.state !== "unavailable")
              this.connectionState = { state: "unavailable", message: desktopError(error).message };
            this.onChange();
          },
        )
        .finally(() => {
          this.recoveringTransport = false;
        });
    }, delay);
    this.reconnectTimer.unref?.();
  }
  /** @param {import("node:fs").Stats} pending */
  async safeGuiArchiveHome(pending) {
    const { guiProfile, home } = this.options;
    if (!guiProfile || resolve(home) !== resolve(guiProfile, "areal-core")) return false;
    // 登记失败与真正备份之间目录可能被替换，两次都核对路径和目录身份。
    const profile = await realpath(guiProfile);
    const current = await lstat(home);
    return (
      this.home === join(profile, "areal-core") &&
      current.isDirectory() &&
      current.dev === pending.dev &&
      current.ino === pending.ino &&
      !this.home.split(sep).includes(".areal") &&
      !(await pathExists(join(home, ".git"))) &&
      // 备份后新建的空目录即使再次收到同一错误，也没有可供备份的数据。
      (await readdir(home)).length > 0
    );
  }
  async archiveGuiData() {
    if (
      !this.pendingGuiHome ||
      this.archiving ||
      this.connecting ||
      this.disposed ||
      this.status.connected ||
      this.hostStopInFlight ||
      this.lifecyclePending ||
      this.connectionState.state !== "unavailable" ||
      this.connectionState.recovery !== "archiveGuiData"
    )
      throw new Error("GUI archive unavailable");
    this.archiving = this.archiveAndReconnect(this.pendingGuiHome);
    return this.archiving;
  }
  /** @param {import("node:fs").Stats} pending */
  async archiveAndReconnect(pending) {
    try {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
      const base = this.home + ".backup-" + stamp;
      let backup = base;
      for (let index = 1; await pathExists(backup); index++) {
        if (index > 1000) throw new Error("No available GUI backup name");
        backup = base + "-" + index;
      }
      if (!(await this.safeGuiArchiveHome(pending))) throw new Error("Unsafe GUI archive location");
      if (
        this.disposed ||
        this.pendingGuiHome !== pending ||
        this.hostStopInFlight ||
        this.connectionState.recovery !== "archiveGuiData" ||
        this.connectionState.state !== "unavailable"
      )
        throw new Error("GUI archive canceled");
      await rename(this.home, backup);
      this.pendingGuiHome = undefined;
    } finally {
      this.archiving = undefined;
    }
    await this.init();
  }
  /** @param {{automatic?:boolean}} [options] @returns {Promise<void>} */
  async init({ automatic = false } = {}) {
    if (this.archiving) throw new Error("GUI archive in progress");
    if (this.disposed) throw new Error("GUI 连接已关闭");
    if (this.hostStopInFlight || this.restarting)
      throw Object.assign(new Error("Host 停止操作仍在处理中，请完成后重新连接"), {
        code: "LIFECYCLE_BLOCKED",
      });
    if (this.connecting) return this.connecting;
    this.connecting = Promise.resolve()
      .then(async () => {
        if (this.disposed) throw new Error("GUI 连接已关闭");
        if (this.status.connected && !this.lifecyclePending) return;
        this.clearReconnect();
        this.initializing = true;
        this.pendingGuiHome = undefined;
        this.verifiedDesktopHost = undefined;
        this.connectionState = { state: "connecting" };
        this.onChange();
        if (automatic && this.lifecyclePending) {
          await this.checkLifecycle();
          if (this.lifecyclePending) return;
        }
        if (automatic && this.serviceExited) {
          this.connectionState = this.hostRecoveryState();
          return;
        }
        this.reconnectBlocked = false;
        await this.initialize({ recover: automatic });
        this.lifecycleViews.clear();
        this.hostStopResources.clear();
        if (this.status.connected) this.options.onConnected?.(this);
      })
      .catch(
        /** @param {unknown} error */ async (error) => {
          if (record(error) && record(error.lifecycle) && error.lifecycle.operation) {
            await this.presentLifecycle(/** @type {LifecycleReply} */ (error.lifecycle));
            this.connectionState = this.hostRecoveryState();
            return;
          }
          const failure = desktopError(error);
          const { nativeText } = require("@areal/workbench/node/native-i18n");
          this.connectionState = {
            state: "unavailable",
            message:
              failure.code === "HOST_IDENTITY_CHANGED"
                ? nativeText("host.identityChanged")
                : failure.message,
            ...(typeof failure.code === "string" ? { code: failure.code } : {}),
            ...(this.pendingGuiHome && !this.lifecyclePending
              ? { recovery: "archiveGuiData" }
              : {}),
            ...(record(error) && error.prerequisite ? { prerequisite: error.prerequisite } : {}),
          };
          if (
            canRetryConnection(error) &&
            (automatic ||
              ["SERVICE_NOT_READY", "DISCONNECTED"].some((code) => code === failure.code))
          )
            this.scheduleReconnect();
          this.onChange();
          throw error;
        },
      )
      .finally(() => {
        this.initializing = false;
        this.connecting = null;
        this.onChange();
      });
    return this.connecting;
  }
  /** @param {{recover?:boolean}} [options] @returns {Promise<void>} */
  async initialize({ recover = false } = {}) {
    const trace = startupTrace("service.initialize");
    try {
      trace.advance("prepare_dir");
      await mkdir(this.home, { recursive: true, mode: 0o700 });
      this.home = await realpath(this.home);
      if (this.disposed) throw new Error("GUI 连接已关闭");
      await this.initializeHostBackend({ recover, trace });
      trace.finish("ok");
    } catch (error) {
      trace.finish("error", error);
      throw error;
    }
  }
  /** @param {{recover?:boolean,trace?:ReturnType<typeof startupTrace>}} [input] */
  async initializeHostBackend({ recover = false, trace = undefined } = {}) {
    const options = {
      ...this.options,
      home: this.home,
      userHome: this.options.userHome ?? this.app.getPath("home"),
    };
    if (!options.binary || !options.hostHome || !options.guiProfile || !options.harnessHome)
      throw new Error("Host 后台启动配置不完整");
    const binary = options.binary;
    if (!recover) {
      this.setStartupStage("prerequisites");
      await this.prerequisiteCheck({ app: { isPackaged: this.app.isPackaged === true } });
    }
    // 初次旧凭据导入仍由持有原单实例和 safeStorage 的 Main 完成。
    const { GuiSourceSession } = require("@areal/client/gui-source");
    const rawSource = {
      profile: options.guiProfile,
      coreHome: this.home,
      legacyServiceHome: options.harnessHome,
    };
    const source = new GuiSourceSession({
      binary,
      home: options.hostHome,
      source: rawSource,
      encryption: require("electron").safeStorage,
      singletonHeld: true,
      requireAttached: true,
    });
    const previousHostTarget = this.desktopOwner.target;
    try {
      this.setStartupStage("host");
      trace?.advance("ensure_host");
      await this.desktopOwner.connect(source.client, options.hostHome, binary, {
        profile: options.guiProfile,
        automatic: recover,
        signal: this.lifecycleAbort.signal,
      });
      // 先附着的 Host 对 Core 可执行文件拥有权威。打包应用路径可能与暂存 Host 不同。
      // 在发出任何 workbench 请求前核验暂存和旧版 Host 身份。
      // 无法安全映射到应用包路径时省略 binary，由已附着的 Host 使用自身 Core。
      source.options.binary = await this.desktopOwner.authoritativeExecutable(binary);
      // 凭据交接等后续步骤也可能报 migrationPending，只有来源登记失败才允许备份。
      try {
        await source.init({ deferCredentials: true });
        const handoff = source.migrating;
        if (handoff) {
          this.handoffs.add(handoff);
          void handoff.then(
            () => this.handoffs.delete(handoff),
            () => this.handoffs.delete(handoff),
          );
        }
      } catch (error) {
        if (desktopError(error).code === "migrationPending") {
          const pending = await lstat(this.home).catch(() => undefined);
          if (pending && (await this.safeGuiArchiveHome(pending).catch(() => false)))
            this.pendingGuiHome = pending;
        }
        throw error;
      }
      this.setStartupStage("workbench");
      const prepared = await source.prepareNative(options, process.env);
      if (this.disposed) throw new Error("GUI 连接已关闭");
      this.setStartupStage("attach");
      await this.connectNativeHost(source, prepared.options, previousHostTarget);
      await this.connectNativeShell(source);
      this.desktopOwner.assertOwned(source.client);
      this.status = { connected: true };
      this.connectionState = { state: "ready" };
      this.clearReconnect();
      this.reconnectAttempts = 0;
      this.lifecycleError = null;
    } catch (error) {
      this.closeNativeHost();
      this.desktopOwner.target = previousHostTarget;
      this.status.connected = false;
      throw error;
    } finally {
      this.setStartupStage(undefined);
      source.close();
    }
  }
  /** @param {string} path @returns {Promise<unknown>} */
  async addProject(path) {
    if (!this.nativeHostEpoch) await this.init();
    const epoch = this.nativeHostEpoch;
    const result = await this.nativeHostCall("worktree.project.add", { root: path });
    if (!epoch || this.nativeHostEpoch !== epoch || this.disposed)
      throw Object.assign(new Error("Project source changed; read the original registration"), {
        code: "RESYNC_REQUIRED",
        submissionUnknown: false,
      });
    if (
      !record(result) ||
      typeof result.projectId !== "string" ||
      !/^[a-f0-9]{24}$/.test(result.projectId)
    )
      throw new Error("Invalid native project registration");
    return result.projectId;
  }
  /** @param {Record<string,unknown>} request */
  async nativeGuiTerminalCommand(request) {
    const epoch = this.nativeHostEpoch;
    try {
      const value = await this.nativeHostCall("terminal.command", {
        ...request,
        guiOwned: true,
      });
      if (!epoch || this.nativeHostEpoch !== epoch)
        throw Object.assign(new Error("Original terminal attachment changed"), {
          code: "RESYNC_REQUIRED",
        });
      return value;
    } catch (error) {
      const semantics = commandSemantics("manage", request);
      if (semantics.effect === "mutation" && record(error)) {
        error.requestId ??= request.requestId;
        const code = String(error.code ?? "");
        if (
          !error.outcome &&
          !["COMMAND_FAILED", "INVALID_PARAMS", "FORBIDDEN", "CORE_INCOMPATIBLE"].includes(code)
        )
          error.submissionUnknown = true;
      }
      throw error;
    }
  }
  /** @param {import('@areal/workbench/shell-ipc').TerminalRequest} request */
  async terminalProcess(request) {
    if (this.disposed || !this.status.connected || !this.nativeHostEpoch)
      throw new Error("原终端连接不可用");
    this.assertLifecycleScope("manage", request);
    const epoch = this.nativeHostEpoch;
    const owner = "id" in request ? this.guiTerminals.get(request.id) : undefined;
    if (request.guiOwned !== true && !owner)
      throw Object.assign(new Error("缺少原窗口终端归属"), { code: "INVALID_DESKTOP_REQUEST" });
    if (
      "id" in request &&
      (!owner ||
        owner.epoch !== epoch ||
        owner.projectId !== request.projectId ||
        owner.threadId !== request.threadId)
    )
      throw Object.assign(new Error("原终端连接已改变"), {
        code: "RESYNC_REQUIRED",
        submissionUnknown: false,
      });
    /** @type {Record<string,unknown>} */
    const params = { ...request };
    const semantics = commandSemantics("manage", params);
    if (semantics.requestId) params[semantics.requestId] ??= randomUUID();
    const recovery = request.operation === "processSubmission";
    const starting = request.operation === "processStart" || recovery;
    const scope = starting ? readGuiThreadIdentity(request) : undefined;
    const pending = this.nativeGuiTerminalCommand(params).then((value) => {
      if (epoch !== this.nativeHostEpoch)
        throw Object.assign(new Error("原终端连接已改变"), {
          code: "RESYNC_REQUIRED",
          submissionUnknown: semantics.effect === "mutation",
          requestId: params.requestId,
        });
      if (scope) {
        const response = readGuiProcessResponse(value, params.requestId, request);
        if (response.confirmed && !this.guiTerminals.has(response.id))
          this.guiTerminals.set(response.id, { ...scope, id: response.id, epoch });
      }
      return value;
    });
    if (starting) this.guiTerminalStarts.add(pending);
    try {
      return await pending;
    } finally {
      this.guiTerminalStarts.delete(pending);
    }
  }
  /** @param {string} name @param {Record<string,unknown>} request @returns {Promise<unknown>} */
  async command(name, request) {
    if (this.disposed) throw new Error("GUI 连接已关闭");
    if (this.connecting) await this.connecting.catch(() => {});
    // Only explicit reconnect opens a stopped service. Periodic panel reads must
    // not undo the user's stop action; in-flight commands are never replayed.
    if (name === "connect" && !this.status.connected) await this.init();
    if (this.disposed) throw new Error("GUI 连接已关闭");
    if (!this.status.connected) throw new Error("后台尚未连接，请先处理后台连接提示");
    if (name === "stop")
      throw Object.assign(new Error("请通过 Host 暂停当前轮次"), {
        code: "CAPABILITY_UNAVAILABLE",
        outcome: { kind: "noMutation" },
      });
    this.assertLifecycleScope(name, request);
    if (["cloud", "cloudSession"].includes(name)) {
      const epoch = this.nativeHostEpoch;
      const value = await this.nativeHostCall(
        name === "cloud" ? "cloud.settings" : "cloud.session",
        request,
      );
      if (!epoch || this.nativeHostEpoch !== epoch || this.disposed)
        throw Object.assign(new Error("Original native source changed"), {
          code: "RESYNC_REQUIRED",
        });
      return value;
    }
    const { guiOwned: _guiOwned, ...params } = request;
    const semantics = commandSemantics(name, params);
    const epoch = this.nativeHostEpoch;
    const source = this.nativeHostSource;
    const transport = this.nativeHost;
    if (!epoch || !transport || transport.closed)
      throw Object.assign(new Error("Host 操作入口尚未就绪，请重新连接"), {
        code: "CAPABILITY_UNAVAILABLE",
        outcome: { kind: "noMutation" },
      });
    if (semantics.requestId) params[semantics.requestId] ??= randomUUID();
    try {
      const value = await transport.command(name, params);
      if (this.disposed || this.nativeHostEpoch !== epoch || this.nativeHostSource !== source)
        throw Object.assign(new Error("Original native source changed"), {
          code: "RESYNC_REQUIRED",
          submissionUnknown: semantics.effect === "mutation",
        });
      return value;
    } catch (error) {
      if (semantics.effect === "mutation" && record(error)) {
        if (semantics.requestId) error.requestId ??= params[semantics.requestId];
        // 无Host拒绝证据的传输错误保留原提交，不能重新发送。
        if (error.code === "TASK_REJECTED") {
          error.submissionUnknown = false;
          error.outcome = { kind: "rejected" };
        } else if (
          !error.outcome &&
          !["COMMAND_FAILED", "INVALID_PARAMS", "FORBIDDEN", "CORE_INCOMPATIBLE"].includes(
            String(error.code ?? ""),
          )
        )
          error.submissionUnknown = true;
      }
      throw error;
    }
  }
  /** @param {Record<string,unknown>} request @returns {Promise<unknown>} */
  async nativeResourceRead(request) {
    const epoch = this.nativeHostEpoch;
    const value = await this.nativeHostCall("resources.command", request);
    if (!epoch || this.nativeHostEpoch !== epoch || this.disposed)
      throw Object.assign(new Error("Original native source changed"), { code: "RESYNC_REQUIRED" });
    return value;
  }
  /** @param {Record<string,unknown>} request @returns {Promise<unknown>} */
  async resources(request) {
    return require("@areal/workbench/desktop-contract/desktop-control-resources").readResourceInspections(
      await this.nativeResourceRead(request),
    );
  }
  async serviceStatus() {
    if (!this.status.connected) throw new Error("后台尚未连接");
    const value = await this.nativeResourceRead({ operation: "status" });
    /** @type {typeof import('@areal/workbench/desktop-contract/desktop-control').validateResponse} */
    const validate = require("@areal/workbench/desktop-contract/desktop-control").validateResponse;
    validate("serviceStatus", {}, value);
    return value;
  }
  /** @param {'status'|'install'|'uninstall'} operation @param {()=>Promise<unknown>} [stop] @returns {Promise<import('@areal/workbench/desktop-contract/desktop-control').HostInstallation>} */
  async hostInstallation(operation, stop) {
    if (!this.options.binary || !this.options.hostHome) throw new Error("Host 程序尚未配置");
    if (operation !== "status") {
      if (this.lifecyclePending && !this.serviceExited) {
        await this.checkLifecycle();
        if (this.lifecyclePending && !this.serviceExited)
          throw new Error("请先核查并完成原后台停止请求，再更改登录自启");
      }
      if (operation === "uninstall" && this.status.connected) {
        const result = await stop?.();
        if (!record(result) || result.stopped !== true)
          throw new Error("请先完成后台停止，再关闭登录自启");
      }
    }
    const { stdout } = await executeHost(
      this.options.binary,
      operation === "status"
        ? ["host", "service-status", "--json"]
        : operation === "uninstall"
          ? ["host", "uninstall", "--stopped-only"]
          : ["host", "install"],
      { env: { ...process.env, AREAL_HARNESS_HOME: this.options.hostHome }, timeout: 60000 },
    );
    if (operation !== "status") return this.hostInstallation("status");
    return JSON.parse(stdout);
  }
  get latestLifecycle() {
    return [...this.lifecycleViews.values()].at(-1);
  }
  get lifecyclePending() {
    const view = this.latestLifecycle;
    return !!view && !view.settled;
  }
  get serviceExited() {
    return !this.status.connected && this.latestLifecycle?.stopped === true;
  }
  /** @param {"settle"|"status"} command @param {string[]} args @param {Target} [target] @param {number} [timeout] */
  async lifecycleCommand(command, args, target, timeout) {
    const { binary, hostHome, guiProfile } = this.options;
    if (!binary || !hostHome) throw new Error("Host 程序尚未配置");
    if (target && target.home !== (await realpath(hostHome)))
      throw Object.assign(new Error("后台目录已变化"), { code: "HOST_IDENTITY_CHANGED" });
    return hostLifecycle(
      binary,
      hostHome,
      command,
      [
        ...args,
        ...(target
          ? ["--expected-host-id", target.hostId, "--expected-generation", target.generation]
          : []),
      ],
      guiProfile ?? this.home,
      this.lifecycleAbort.signal,
      timeout,
    );
  }
  async packageRuntime() {
    const target = this.desktopOwner.target;
    if (
      this.lifecyclePending ||
      !this.status.connected ||
      !target?.bundleDigest ||
      this.hostStopInFlight ||
      this.restarting
    )
      return;
    const view = await this.lifecycleCommand(
      "settle",
      ["--intent", "prepare-install", "--check-only", "--verify-runtime"],
      target,
      120000,
    );
    if (
      target !== this.desktopOwner.target ||
      !this.status.connected ||
      view.outcome !== "external" ||
      view.runtime?.pid !== target.pid ||
      view.runtime.generation !== target.generation
    )
      throw new Error("后台已换代");
    return view.runtime;
  }
  /** @returns {Promise<"ready"|"offline"|"blocked">} */
  async installReadiness() {
    const changing = () =>
      this.connecting ||
      this.initializing ||
      this.archiving ||
      this.handoffs.size ||
      this.hostStopInFlight ||
      this.restarting;
    if (changing()) return "blocked";
    if (this.serviceExited) return "ready";
    if (this.lifecyclePending) return "blocked";
    const target = this.desktopOwner.target;
    const epoch = this.nativeHostEpoch;
    const unchanged = () =>
      !changing() &&
      !this.lifecyclePending &&
      this.desktopOwner.target === target &&
      (!this.nativeHostEpoch || this.nativeHostEpoch === epoch);
    try {
      if (!this.status.connected || target?.bundleDigest) {
        const result = await this.lifecycleCommand(
          "settle",
          ["--intent", "prepare-install", "--check-only"],
          target,
          4000,
        );
        if (result.readiness === "offline" && unchanged()) return "offline";
        if (result.readiness !== "ready") return "blocked";
      } else if ((await installRead(this.serviceStatus())).canStop !== true) return "blocked";
      return unchanged() && this.nativeHostEpoch === epoch && this.status.connected
        ? "ready"
        : "blocked";
    } catch (error) {
      const code = record(error) ? error.code : undefined;
      return unchanged() &&
        [
          "ENOENT",
          "ECONNREFUSED",
          "ECONNRESET",
          "EPIPE",
          "ETIMEDOUT",
          "DISCONNECTED",
          "TIMEOUT",
        ].includes(String(code))
        ? "offline"
        : "blocked";
    }
  }
  async hasUpdateWork() {
    return (await this.installReadiness()) === "blocked";
  }

  /** @param {string} version */
  async checkRuntimeUpdate(version) {
    const target = this.desktopOwner.target;
    this.runtimeUpdate = undefined;
    if (
      !target ||
      target.managed ||
      target.appRunId ||
      !this.options.binary ||
      !target.bundleDigest ||
      !process.env.AREAL_STAGED_RUNTIME_CACHE ||
      !require("../update/config.cjs").newer(version, target.version)
    )
      return;
    const { stdout } = await executeHost(this.options.binary, ["host", "stage-update"], {
      env: hostEnvironment(target.home),
      timeout: 120000,
    });
    const offer = JSON.parse(stdout);
    if (
      target === this.desktopOwner.target &&
      offer?.version === version &&
      /^[a-f0-9]{64}$/.test(offer.bundleDigest) &&
      offer.bundleDigest !== target.bundleDigest
    ) {
      this.runtimeUpdate = { version, digest: String(offer.bundleDigest), target };
      this.onChange();
    }
  }
  async restartHost() {
    const offer = this.runtimeUpdate;
    if (
      !offer ||
      this.restarting ||
      this.hostStopInFlight ||
      this.connecting ||
      this.lifecyclePending ||
      this.disposed
    )
      return;
    this.restarting = true;
    let verified = false;
    try {
      const { nativeText } = require("@areal/workbench/node/native-i18n");
      const answer = await this.showMessageBox({
        type: "warning",
        message: nativeText("host.restartUpgrade") + " " + offer.version + "?",
        detail: nativeText("host.stopImpact"),
        buttons: [nativeText("common.cancel"), nativeText("host.restart")],
        defaultId: 0,
        cancelId: 0,
      });
      if (answer.response !== 1) return;
      if (this.desktopOwner.target !== offer.target || this.disposed)
        throw new Error("后台已换代，请重新确认");
      const view = await this.lifecycleCommand(
        "settle",
        [
          "--intent",
          "stop-host",
          "--strategy",
          "cancel",
          "--request-id",
          randomUUID(),
          "--target-version",
          offer.version,
          "--target-digest",
          offer.digest,
        ],
        offer.target,
        60000,
      );
      if (view.operation) await this.presentLifecycle(view);
      if (view.outcome !== "restarted")
        throw Object.assign(new Error("后台升级未完成，请核查原请求"), {
          code: view.code ?? "LIFECYCLE_INCOMPLETE",
          requestId: view.requestId,
        });
      verified = true;
      this.runtimeUpdate = undefined;
      this.disconnected();
    } finally {
      this.restarting = false;
      this.onChange();
    }
    if (verified && !this.disposed) await this.init();
  }
  lifecycleProjection() {
    const operations = [...this.lifecycleViews.values()].flatMap((view) =>
      view.operation ? [view.operation] : [],
    );
    return {
      supported: true,
      operations,
      ...operations.at(-1),
      error: operations.at(-1)?.blocker ? undefined : (this.lifecycleError ?? undefined),
    };
  }
  /** @param {unknown} error */
  reportLifecycleError(error) {
    this.lifecycleError = desktopError(error).message;
    this.onChange();
  }
  hostRecoveryState() {
    const settled = this.latestLifecycle?.settled;
    return {
      state: "unavailable",
      recovery: settled ? "reconnect" : "check",
      message: settled
        ? "原 Host 停止操作已核查，可明确重新连接后台。"
        : "原 Host 停止操作尚未结算，请检查原请求；不会自动启动或重发。",
    };
  }
  /** @returns {Promise<import('@areal/client/node').HostActivity>} */
  async readHostActivity() {
    const client = new HostClient();
    try {
      if (!this.options.hostHome) throw new Error("Host home 尚未配置");
      await client.connect(this.options.hostHome);
      this.desktopOwner.assertOwned(client);
      return await client.activity();
    } finally {
      client.close();
    }
  }
  async collectHostDiagnostics() {
    const client = new HostClient();
    try {
      if (!this.options.hostHome) return null;
      await client.connect(this.options.hostHome);
      this.desktopOwner.assertOwned(client);
      return await client.diagnosticsCollect();
    } catch {
      return null;
    } finally {
      client.close();
    }
  }
  async readHostHealthSummary() {
    const client = new HostClient();
    try {
      if (!this.options.hostHome) return null;
      await client.connect(this.options.hostHome);
      this.desktopOwner.assertOwned(client);
      return await client.diagnosticsHealthSummary();
    } catch {
      return null;
    } finally {
      client.close();
    }
  }
  /** @param {LifecycleReply} view @returns {Promise<HostLifecycleResult>} */
  async presentLifecycle(view) {
    const operation = view.operation;
    if (
      !operation ||
      operation.requestId !== view.requestId ||
      (view.stopped && (!view.settled || operation.phase !== "completed"))
    )
      throw Object.assign(new Error("后台操作尚未确认"), {
        code: view.code ?? "LIFECYCLE_INCOMPLETE",
        requestId: view.requestId,
      });
    if (operation.blocker)
      Object.assign(operation.blocker, this.shellProjects.get(operation.blocker.projectId));
    const id = operation.requestId;
    const projection = {
      requestId: id,
      operation,
      outcome: view.outcome,
      intent: view.intent,
      strategy: view.strategy,
      settled: view.settled,
      stopped: view.stopped,
      code: view.code,
      targetGeneration: view.targetGeneration,
      targetHostId: view.targetHostId,
    };
    this.lifecycleViews.set(id, projection);
    const connections = this.hostStopResources.get(id);
    if (view.stopped && connections && connections === this.terminalConnections) {
      await Promise.allSettled(this.guiTerminalStarts);
      connections.close();
      if (connections === this.terminalConnections) {
        this.guiTerminals.clear();
        this.disconnected();
      }
    }
    if (view.settled) this.hostStopResources.delete(id);
    if (this.latestLifecycle === projection) {
      this.lifecycleError = null;
      if (!this.status.connected) this.connectionState = this.hostRecoveryState();
    }
    this.onChange();
    return { stopped: view.stopped, operation };
  }
  /** @param {{strategy:'ifIdle'|'cancel',requestId?:string,expectedTarget?:Target,install?:boolean}} options @returns {Promise<HostLifecycleResult>} */
  async requestHostStop({ strategy, requestId, expectedTarget, install = false }) {
    if (this.initializing || this.connecting || this.archiving || this.restarting || this.disposed)
      throw Object.assign(new Error("后台连接或更新仍在处理中，请完成后停止 Host"), {
        code: "LIFECYCLE_BLOCKED",
      });
    if (strategy !== "ifIdle" && strategy !== "cancel") throw new Error("Host 停止策略无效");
    if (this.hostStopInFlight) return this.hostStopInFlight;
    const target = expectedTarget ?? this.desktopOwner.target;
    const previous = this.latestLifecycle;
    const intent = install ? "prepare-install" : "stop-host";
    const same =
      previous?.intent === intent &&
      previous.strategy === strategy &&
      (!target ||
        (previous.targetHostId === target.hostId &&
          previous.targetGeneration === target.generation));
    if (
      !requestId &&
      !expectedTarget &&
      same &&
      previous.stopped &&
      previous.settled &&
      previous.requestId
    )
      return this.presentLifecycle(
        await this.lifecycleCommand("status", ["--request-id", previous.requestId]),
      );
    const id =
      requestId ?? (same && !previous.settled ? previous.requestId : undefined) ?? randomUUID();
    this.clearReconnect();
    const connections = this.terminalConnections;
    const submission = this.lifecycleCommand(
      "settle",
      [
        "--intent",
        intent,
        "--strategy",
        strategy === "ifIdle" ? "if-idle" : "cancel",
        "--request-id",
        id,
      ],
      target,
    );
    this.hostStopInFlight = submission
      .then(async (view) => {
        if (view.requestId === id && !this.lifecycleViews.has(id) && view.operation)
          this.hostStopResources.set(id, connections);
        return this.presentLifecycle(view);
      })
      .finally(() => {
        this.hostStopInFlight = undefined;
      });
    return this.hostStopInFlight;
  }
  async checkLifecycle() {
    const view = this.latestLifecycle;
    const status = await this.lifecycleCommand(
      "status",
      view?.requestId ? ["--request-id", view.requestId] : [],
    );
    if (view === this.latestLifecycle && status.operation) await this.presentLifecycle(status);
    return this.lifecycleProjection();
  }
  /** @param {string} name @param {Record<string,unknown>} [request] */
  assertLifecycleScope(name, request = {}) {
    if (
      ["list", "open", "reconcile", "queue"].includes(name) ||
      commandSemantics(name, request).effect === "read" ||
      (name === "manage" && request.operation === "toolAcknowledge")
    )
      return;
    if (this.lifecyclePending || this.hostStopInFlight || this.restarting)
      throw Object.assign(new Error("Host 停止操作尚未结算"), {
        code: "LIFECYCLE_INCOMPLETE",
        requestId: this.latestLifecycle?.requestId,
      });
  }
  async settleGuiTerminals() {
    // Main has closed GUI admission, but a create or receipt lookup accepted
    // before quit can still acquire a handle. Wait for both before cleanup.
    // Keep unknown outcomes visible; never replay a create.
    const starts = await Promise.allSettled(this.guiTerminalStarts);
    /** @type {PromiseSettledResult<void>[]} */
    const results = [];
    // Terminals in one Thread share its mutation journal. Parallel terminate
    // calls can reject each other as unresolved submissions during normal quit.
    // Continue checking every owned handle even when one cleanup fails.
    for (const terminal of Array.from(this.guiTerminals.values())) {
      try {
        if (!this.status.connected || terminal.epoch !== this.nativeHostEpoch)
          throw new Error("后台已断开，GUI 终端清理未确认，请从后台资源入口检查");
        /** @param {string} operation @param {boolean} [mutation] */
        const call = (operation, mutation = false) =>
          this.nativeGuiTerminalCommand({
            projectId: terminal.projectId,
            threadId: terminal.threadId,
            id: terminal.id,
            operation,
            ...(mutation ? { requestId: randomUUID() } : {}),
          });
        const readTerminal = async () =>
          readGuiProcesses(await call("processes")).find((p) => p.id === terminal.id);
        const before = await readTerminal();
        if (!before) throw new Error("找不到 GUI 终端，无法确认资源清理");
        if (!before.cleanupConfirmed) {
          await call("processTerminate", true);
          const deadline = Date.now() + 15000;
          for (;;) {
            const current = await readTerminal();
            if (!current) throw new Error("找不到 GUI 终端，无法确认资源清理");
            if (current.cleanupConfirmed) break;
            if (Date.now() >= deadline) throw new Error("GUI 终端资源清理尚未确认");
            await require("node:timers/promises").setTimeout(100);
          }
        }
        this.guiTerminals.delete(terminal.id);
        results.push({ status: "fulfilled", value: undefined });
      } catch (reason) {
        results.push({ status: "rejected", reason });
      }
    }
    const failed = [...starts, ...results].find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }
  async completeApplicationQuit() {
    await Promise.all(this.handoffs);
  }
  async releaseWhenUnused() {
    const target = this.desktopOwner.target;
    if (!target || target.managed || target.appRunId || this.lifecyclePending || this.restarting)
      return;
    await this.lifecycleCommand("settle", ["--intent", "quit-interface"], target);
  }
  abortLifecycle() {
    this.lifecycleAbort.abort();
  }
  async waitForHostTicketOwner() {
    await this.waitForApplicationReady();
    if (
      !this.status.connected ||
      !this.desktopOwner.authenticated ||
      this.restarting ||
      this.hostStopInFlight ||
      this.lifecyclePending
    ) {
      const { nativeText } = require("@areal/workbench/node/native-i18n");
      throw Object.assign(new Error(nativeText("host.notReady")), { code: "SERVICE_NOT_READY" });
    }
  }
  async waitForApplicationReady() {
    if (this.archiving) await this.archiving.catch(() => {});
    if (this.connecting) await this.connecting.catch(() => {});
  }
  async prepareQuit() {
    await this.settleGuiTerminals();
  }
  async shutdown({ offlineInstall = false } = {}) {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.disposed = true;
    this.abortLifecycle();
    this.clearReconnect();
    return (this.shutdownPromise = (async () => {
      try {
        // 离线安装只断开本端，不伪造远端终端清理回执。
        if (!offlineInstall) await this.settleGuiTerminals();
      } finally {
        this.closeNativeHost();
        this.terminalConnections.close({ localOnly: offlineInstall });
        await this.desktopOwner.finish();
      }
    })());
  }
}
/** @param {unknown} value @returns {value is Record<string,unknown>} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

module.exports = {
  SharedCoreBackend,
};

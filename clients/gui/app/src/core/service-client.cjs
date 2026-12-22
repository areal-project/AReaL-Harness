// @ts-check
"use strict";
const { commandSemantics, desktopError } = require("@areal/workbench/desktop-contract");
const { startupTrace } = require("@areal/workbench/node/startup-timing");
const { randomUUID } = require("node:crypto");
const { join, resolve, sep } = require("node:path");
const { lstat, mkdir, readdir, realpath, rename, stat } = require("node:fs/promises");
const { DesktopHostOwner, HostClient, executeHost } = require("@areal/client/node");
const {
  inspectBlocker,
  readHostReceipt,
  projectHostReceipt,
  readOfflineHostReceipt,
  isSettledHostRefusal,
} = require("./host-lifecycle.cjs");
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
/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
/** @param {unknown} value @returns {value is string} */
const uuid = (value) =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
/** @param {number} pid */
async function waitForProcessExit(pid) {
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (desktopError(error).code === "ESRCH") return;
      throw error;
    }
    if (Date.now() >= deadline) throw new Error("后台进程尚未退出，请稍后重试");
    await sleep(50);
  }
}

/** @typedef {import('./host-quit.cjs').Notify} Notify */
/** @typedef {{projectId:string,threadId:string,id:string,epoch:object}} GuiTerminal */
/** @typedef {{stopped:boolean,operation:import('@areal/workbench/desktop-contract/shared').LifecycleViewOperation,receipt?:import('./host-lifecycle.cjs').HostReceipt}} HostLifecycleResult */
/** @typedef {Omit<Partial<ReturnType<typeof import('./service-config.cjs').serviceOptions>>,'home'> & {home:string,configHome?:string,canStartHost?:()=>boolean,showMessageBox?:Notify,app:Pick<Electron.App,'getPath'> & Partial<Pick<Electron.App,'isPackaged'|'getAppPath'>>,onChange?:()=>void,onNotification?:(value:unknown)=>void,prerequisiteCheck?:typeof checkHostPrerequisites}} SharedBackendOptions */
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
    this.takeoverPending = false;
    this.takeoverEpoch = 0;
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
    /** @type {Map<string,import('./host-lifecycle.cjs').HostReference>} */
    this.hostReferences = new Map();
    /** @type {Map<string,{workspace:string,projectName?:string,hidden?:boolean}>} */
    this.shellProjects = new Map();
    /** @type {string[]} */
    this.unavailableWorkspaceIds = [];
    /** @type {Map<string,import('./host-lifecycle.cjs').HostReceipt>} */
    this.hostReceipts = new Map();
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
  /** @param {InstanceType<typeof import('@areal/client/gui-source').GuiSourceSession>} source
   * @param {Record<string,unknown>} options */
  async connectNativeHost(source, options) {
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
      !this.hostReferences.size &&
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
      if (this.connecting) {
        this.scheduleReconnect();
        return;
      }
      // 自动重连与显式启动共用回执核查入口，不能先启动替代后台再检查原操作。
      void this.init({ automatic: true })
        .catch(
          /** @param {unknown} error */ (error) => {
            if (canRetryConnection(error)) return;
            this.reconnectBlocked = true;
            // init 已发布包含错误码和恢复信息的失败快照。
            if (this.connectionState.state !== "unavailable")
              this.connectionState = { state: "unavailable", message: desktopError(error).message };
            this.onChange();
          },
        )
        .finally(() => this.scheduleReconnect());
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
      this.hostReferences.size ||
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
    if (this.hostStopInFlight)
      throw Object.assign(new Error("Host 停止操作仍在处理中，请完成后重新连接"), {
        code: "LIFECYCLE_BLOCKED",
      });
    if (this.connecting) return this.connecting;
    this.connecting = Promise.resolve()
      .then(async () => {
        if (this.disposed) throw new Error("GUI 连接已关闭");
        if (this.status.connected && !this.hostReferences.size) return;
        this.clearReconnect();
        this.initializing = true;
        this.pendingGuiHome = undefined;
        this.verifiedDesktopHost = undefined;
        this.connectionState = { state: "connecting" };
        this.onChange();
        let reconnectHost = false;
        if (this.hostReferences.size) {
          for (const reference of this.hostReferences.values()) await this.readHostStop(reference);
          if (
            (automatic &&
              [...this.hostReferences.values()].some(
                (reference) =>
                  this.hostReceipts.get(reference.requestId)?.preparationInterrupted !== true,
              )) ||
            [...this.hostReferences.values()].some((reference) => {
              const receipt = this.hostReceipts.get(reference.requestId);
              return receipt?.state !== "completed" && !isSettledHostRefusal(receipt);
            })
          ) {
            this.connectionState = this.hostRecoveryState();
            return;
          }
          reconnectHost = true;
        }
        this.reconnectBlocked = false;
        await this.initialize({ recover: automatic });
        if (reconnectHost) {
          this.hostReferences.clear();
          this.hostReceipts.clear();
          this.hostStopResources.clear();
        }
      })
      .catch(
        /** @param {unknown} error */ (error) => {
          const failure = desktopError(error);
          const { nativeText } = require("@areal/workbench/node/native-i18n");
          // 独立或旧版后台拒绝停止时直接展示带 PID 的可操作提示，避免用户只看到泛化失败。
          const takeoverMessage =
            record(error) &&
            error.reason === "HOST_TAKEOVER_BLOCKED" &&
            typeof error.pid === "number" &&
            Number.isSafeInteger(error.pid)
              ? nativeText("host.takeoverBlocked", { pid: error.pid })
              : failure.code === "LIFECYCLE_CANCELED"
                ? nativeText("host.takeoverCanceled")
                : failure.code === "HOST_IDENTITY_CHANGED"
                  ? nativeText("host.identityChanged")
                  : failure.message;
          this.connectionState = {
            state: "unavailable",
            message: takeoverMessage,
            ...(typeof failure.code === "string" ? { code: failure.code } : {}),
            ...(this.pendingGuiHome && !this.hostReferences.size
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
        this.takeoverPending = false;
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
    });
    try {
      this.setStartupStage("host");
      trace?.advance("ensure_host");
      await this.desktopOwner.connect(source.client, options.hostHome, binary, async () => {
        const { nativeText } = require("@areal/workbench/node/native-i18n");
        this.takeoverEpoch++;
        this.takeoverPending = true;
        const answer = await this.showMessageBox({
          type: "warning",
          message: nativeText("host.takeoverQuestion"),
          buttons: [nativeText("common.cancel"), nativeText("host.takeoverConfirm")],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        return answer.response === 1;
      });
      this.takeoverPending = false;
      // 凭据交接等后续步骤也可能报 migrationPending，只有来源登记失败才允许备份。
      try {
        await source.init({ deferCredentials: true });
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
      await this.connectNativeHost(source, prepared.options);
      await this.connectNativeShell(source);
      this.status = { connected: true };
      this.connectionState = { state: "ready" };
      this.clearReconnect();
      this.reconnectAttempts = 0;
      this.lifecycleError = null;
    } catch (error) {
      this.closeNativeHost();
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
      for (const reference of this.hostReferences.values()) {
        await this.readHostStop(reference);
        if (
          !["completed", "blocked"].includes(
            this.hostReceipts.get(reference.requestId)?.state ?? "",
          )
        )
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
  get serviceExited() {
    const original = [...this.hostReferences.values()].at(-1);
    if (
      this.status.connected ||
      !original?.pid ||
      this.hostReceipts.get(original.requestId)?.state !== "completed"
    )
      return false;
    try {
      process.kill(original.pid, 0);
    } catch (error) {
      return desktopError(error).code === "ESRCH";
    }
    return false;
  }
  async hasUpdateWork() {
    if (this.serviceExited) return false;
    const original = [...this.hostReferences.values()].at(-1);
    if (
      !this.status.connected &&
      original?.pid &&
      this.hostReceipts.get(original.requestId)?.state === "completed"
    ) {
      try {
        await waitForProcessExit(original.pid);
        return this.status.connected || !this.serviceExited;
      } catch {
        return true;
      }
    }
    try {
      return (await this.serviceStatus()).canStop !== true;
    } catch {
      return true;
    }
  }
  lifecycleProjection() {
    const operations = Array.from(this.hostReferences.values(), (reference) =>
      projectHostReceipt(reference, this.hostReceipts.get(reference.requestId)),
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
    const settled = [...this.hostReferences.values()].every((reference) => {
      const receipt = this.hostReceipts.get(reference.requestId);
      return receipt?.state === "completed" || isSettledHostRefusal(receipt);
    });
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
  /** @param {import('./host-lifecycle.cjs').HostReference} reference @param {unknown} value @returns {Promise<HostLifecycleResult>} */
  async acceptHostStop(reference, value) {
    const receipt = readHostReceipt(reference, value);
    if (receipt.blocker && !reference.blocker) {
      const { projectId, method, blockerRequestId, generation, stage } = receipt.blocker;
      reference.blocker = {
        projectId,
        method,
        blockerRequestId,
        generation,
        stage,
        ...this.shellProjects.get(projectId),
        reason: stage === "preparing" ? "preparing" : "admissionUnknown",
      };
    }
    this.hostReceipts.set(reference.requestId, receipt);
    if (
      receipt.state === "completed" &&
      this.hostStopResources.get(reference.requestId) === this.terminalConnections
    ) {
      const connections = this.terminalConnections;
      await Promise.allSettled(this.guiTerminalStarts);
      connections.close();
      if (this.terminalConnections === connections) {
        this.guiTerminals.clear();
        this.disconnected();
        this.connectionState = this.hostRecoveryState();
      }
    }
    if (receipt.state === "completed" || receipt.state === "blocked")
      this.hostStopResources.delete(reference.requestId);
    // 历史回执只能更新自身，顶层错误归当前显示的停止请求。
    if ([...this.hostReferences.values()].at(-1) === reference) this.lifecycleError = null;
    this.onChange();
    return {
      stopped: receipt.state === "completed",
      operation: projectHostReceipt(reference, receipt),
      receipt,
    };
  }
  /** @param {import('./host-lifecycle.cjs').HostReference} reference @returns {Promise<HostLifecycleResult>} */
  async readHostStop(reference) {
    const client = new HostClient({ stopBlockers: true });
    let value;
    try {
      await client.connect(reference.home);
      if (client.hostId !== reference.hostId) throw new Error("Host identity changed");
      value = (await client.operation(reference.requestId)).operation;
    } catch {
      if (this.options.binary) {
        value = await readOfflineHostReceipt(this.options.binary, reference);
        if (
          value?.preparationPending === true &&
          value.projects.every((target) => target.dispatch === "notStarted")
        ) {
          // 已确认未派发的停止准备交给轻量 Host 结算；不唤醒 Core，也不另发停止。
          client.close();
          await this.desktopOwner.connect(
            client,
            reference.home,
            this.options.binary,
            async () => false,
            false,
          );
          if (client.hostId !== reference.hostId) throw new Error("Host identity changed");
          value = (await client.operation(reference.requestId)).operation;
        }
      }
    } finally {
      client.close();
    }
    if (value != null) return this.acceptHostStop(reference, value);
    const known = this.hostReceipts.get(reference.requestId);
    if (known)
      return {
        stopped: known.state === "completed",
        operation: projectHostReceipt(reference, known),
        receipt: known,
      };
    this.onChange();
    return { stopped: false, operation: projectHostReceipt(reference) };
  }
  /** @param {{strategy:'ifIdle'|'cancel',requestId?:string,expectedTarget?:{home:string,hostId:string,generation:string}}} options @returns {Promise<HostLifecycleResult>} */
  async requestHostStop({ strategy, requestId, expectedTarget }) {
    if (this.initializing || this.connecting || this.archiving)
      throw Object.assign(new Error("后台连接或更新仍在处理中，请完成后停止 Host"), {
        code: "LIFECYCLE_BLOCKED",
      });
    if (strategy !== "ifIdle" && strategy !== "cancel") throw new Error("Host 停止策略无效");
    if (this.hostStopInFlight) return this.hostStopInFlight;
    return (this.hostStopInFlight = this.submitHostStop(
      strategy,
      requestId,
      expectedTarget,
    ).finally(() => {
      this.hostStopInFlight = undefined;
    }));
  }
  /** @param {'ifIdle'|'cancel'} strategy @param {string} [requestId] @param {{home:string,hostId:string,generation:string}} [expectedTarget] @returns {Promise<HostLifecycleResult>} */
  async submitHostStop(strategy, requestId, expectedTarget) {
    if (requestId && !uuid(requestId)) throw new Error("Host 请求身份无效");
    const latest = [...this.hostReferences.values()].at(-1);
    const original = requestId
      ? this.hostReferences.get(requestId)
      : latest && !isSettledHostRefusal(this.hostReceipts.get(latest.requestId))
        ? latest
        : undefined;
    if (original) {
      if (requestId && original.strategy !== strategy)
        throw Object.assign(new Error("原 Host 请求不能更换策略"), {
          code: "LIFECYCLE_REQUEST_CONFLICT",
        });
      const result = await this.readHostStop(original);
      if (requestId || !result.stopped) return result;
      const current = new HostClient();
      try {
        await current.connect(this.options.hostHome ?? original.home);
        if (current.hostId === original.hostId && current.generation === original.generation)
          return result;
      } catch (error) {
        if (["ENOENT", "ECONNREFUSED"].includes(String(desktopError(error).code))) return result;
        throw error;
      } finally {
        current.close();
      }
    }
    const client = new HostClient({ stopBlockers: true });
    try {
      if (!this.options.hostHome) throw new Error("Host home 尚未配置");
      await client.connect(this.options.hostHome);
      client.requireCapability("stopOperations");
      if (
        expectedTarget &&
        (client.home !== expectedTarget.home ||
          client.hostId !== expectedTarget.hostId ||
          client.generation !== expectedTarget.generation)
      )
        throw Object.assign(new Error("后台身份在确认期间发生变化，请重新确认后再操作"), {
          code: "HOST_IDENTITY_CHANGED",
        });
      this.desktopOwner.assertOwned(client);
      const reference = {
        kind: /** @type {const} */ ("stopHost"),
        requestId: requestId ?? randomUUID(),
        home: client.home,
        hostId: client.hostId,
        generation: client.generation,
        strategy,
        ...(this.nativeHostEpoch && client.identity ? { pid: client.identity.pid } : {}),
      };
      this.hostReferences.set(reference.requestId, reference);
      this.hostStopResources.set(reference.requestId, this.terminalConnections);
      this.clearReconnect();
      this.onChange();
      try {
        return this.acceptHostStop(
          reference,
          await client.stop(reference.requestId, reference.generation, strategy),
        );
      } catch (cause) {
        const refusalCode = cause instanceof Error && "code" in cause ? String(cause.code) : "";
        if (
          ["admissionUnknown", "stopInProgress", "generationMismatch", "invalidRequest"].includes(
            refusalCode,
          ) &&
          client.socket &&
          !client.socket.destroyed &&
          client.hostId === reference.hostId &&
          client.generation === reference.generation
        ) {
          try {
            const confirmed = (await client.operation(reference.requestId))?.operation;
            if (confirmed != null) return this.acceptHostStop(reference, confirmed);
            if (client.socket && !client.socket.destroyed) {
              // 同代已认证连接确认此次 host.stop 未受理；仅撤回这一条新引用，保留其它未决记录。
              this.hostReferences.delete(reference.requestId);
              this.hostReceipts.delete(reference.requestId);
              this.hostStopResources.delete(reference.requestId);
              this.onChange();
              throw cause;
            }
          } catch (verifyError) {
            if (verifyError === cause) throw cause;
          }
        }
        return this.readHostStop(reference);
      }
    } finally {
      client.close();
    }
  }

  async checkLifecycle() {
    const references = [...this.hostReferences.values()];
    const latest = references.at(-1);
    for (const reference of references) {
      if (!reference.blocker) {
        await this.readHostStop(reference);
        continue;
      }
      if (reference !== latest) continue;
      const client = new HostClient({ stopBlockers: true });
      try {
        await client.connect(reference.home);
        if (client.hostId !== reference.hostId) throw new Error("Host identity changed");
        const { operation } = await client.operation(reference.blocker.blockerRequestId);
        inspectBlocker(reference, operation);
      } finally {
        client.close();
      }
    }
    if (latest && !latest.blocker && [...this.hostReferences.values()].at(-1) === latest)
      this.lifecycleError = null;
    if (this.hostReferences.size && !this.status.connected)
      this.connectionState = this.hostRecoveryState();
    this.onChange();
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
    for (const reference of this.hostReferences.values()) {
      if (isSettledHostRefusal(this.hostReceipts.get(reference.requestId))) continue;
      throw Object.assign(new Error("Host 停止操作尚未结算"), {
        code: "LIFECYCLE_INCOMPLETE",
        requestId: reference.requestId,
      });
    }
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
        const before = readGuiProcesses(await call("processes")).find((p) => p.id === terminal.id);
        if (!before) throw new Error("找不到 GUI 终端，无法确认资源清理");
        if (!before.cleanupConfirmed) {
          await call("processTerminate", true);
          if (
            !readGuiProcesses(await call("processes")).find((p) => p.id === terminal.id)
              ?.cleanupConfirmed
          )
            throw new Error("GUI 终端资源清理尚未确认");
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
    for (const reference of this.hostReferences.values()) {
      if (
        this.hostReceipts.get(reference.requestId)?.state !== "completed" &&
        !isSettledHostRefusal(this.hostReceipts.get(reference.requestId))
      )
        throw Object.assign(new Error("原 Host 停止请求尚未完成"), {
          code: "LIFECYCLE_INCOMPLETE",
        });
    }
    await this.desktopOwner.finish();
  }
  async waitForHostTicketOwner() {
    await this.waitForApplicationReady();
    if (!this.desktopOwner.authenticated) {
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
  async shutdown() {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.disposed = true;
    this.clearReconnect();
    return (this.shutdownPromise = (async () => {
      try {
        await this.settleGuiTerminals();
      } finally {
        this.closeNativeHost();
        this.terminalConnections.close();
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
  waitForProcessExit,
};

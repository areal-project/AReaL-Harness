// @ts-check
"use strict";
const { startupTrace } = require("@areal/workbench/node/startup-timing");
const startupTraceMain = startupTrace("gui.startup");
startupTraceMain.advance("imports");

const {
  app,
  BrowserWindow,
  Menu,
  dialog,
  nativeTheme,
  nativeImage,
  shell,
  Notification,
  crashReporter,
  systemPreferences,
} = require("electron");
const { join, resolve } = require("node:path");
const {
  handleDesktopIpc,
  onDesktopIpc,
  sendDesktopEvent,
  registerUiProtocol,
  desktopDialogs,
  registerDesktopShell,
} = require("./desktop-ipc.cjs");
const { createOwner } = require("@areal/workbench/node/application-owner");
const { setupUpdater, desktopNetworkSessions } = require("../update/electron.cjs");
const {
  showCoreNotification,
  readNotificationTarget,
  nativeNotificationDelivery,
} = require("@areal/workbench/node/native-notifications");
const { MenuBar } = require("./menu-bar.cjs");
const { normalizeNativeImage, exportDiagnostics: saveDiagnostics } = require("./bug-reports.cjs");
const diagnostics = require("@areal/workbench/node/diagnostics");
const { startSnapShots } = require("./snapshots/host.cjs");
const cfg = require("./service-config.cjs");
/** @type {typeof import("./shell-prefs")} */
const { readShellPreferences } = require("./generated/shell-prefs.cjs");
const { createDesktopNetworkPolicyCoordinator } = require("@areal/workbench/node/desktop-network");
const { SharedCoreBackend } = require("./service-client.cjs");
const { nativeText } = require("@areal/workbench/node/native-i18n");
const { confirmHostStop, hostActivityLabel } = require("./host-quit.cjs");
const { loadThemes, desktopTheme } = require("../themes");
/** @type {typeof import("./bundle-guard.js")} */
const { createBundleGuard } = require("./generated/bundle-guard.cjs");
/** @type {typeof import("./window-controller.js")} */
const { createWindowController } = require("./generated/window-controller.cjs");
/** @type {typeof import("./quit-coordinator.js")} */
const { createQuitCoordinator } = require("./generated/quit-coordinator.cjs");
/** @type {typeof import("./desktop-ipc-handlers.js")} */
const { registerDesktopIpcHandlers } = require("./generated/desktop-ipc-handlers.cjs");

startDesktop();

function startDesktop() {
  startupTraceMain.advance("app_ready");
  app.setName("AReaL Harness GUI");
  if (cfg.needsRepair(app)) {
    startupTraceMain.finish("skipped");
    const { repairSpaces } = /** @type {typeof import("./repair-mode.js")} */ (
      require("./generated/repair-mode.cjs")
    );
    void app
      .whenReady()
      .then(() => repairSpaces(app, dialog))
      .catch(() => app.exit(1));
    return;
  }
  cfg.configureUserData(app);
  const applicationOwner = createOwner(app.getPath("userData"));
  app.setPath("userData", applicationOwner.profile);
  /** @type {ReturnType<typeof readShellPreferences>|undefined} */
  let startupSettings;
  /** @type {unknown} */
  let settingsError;
  try {
    startupSettings = readShellPreferences(app.getPath("userData"), cfg.hostHome(app));
    if (startupSettings.hardwareAcceleration === false) app.disableHardwareAcceleration();
  } catch (error) {
    settingsError = error;
    console.error("Desktop startup settings could not be read", error);
  }
  // Acquire before loading resources or registering shutdown hooks. The userData
  // directory scopes the lock, so explicitly isolated development/test homes coexist.
  if (!app.requestSingleInstanceLock()) {
    console.info("AReaL Harness 界面已在运行，已请求显示已有窗口。");
    startupTraceMain.finish("skipped");
    app.exit(0);
    return;
  }
  const diagnosticsRoots = {
    mainRoot: join(applicationOwner.profile, "diagnostics", "main"),
    hostRoot: cfg.hostHome(app),
  };
  diagnostics.start({
    role: "main",
    root: diagnosticsRoots.mainRoot,
    appRunId: applicationOwner.appRunId,
    version: app.getVersion(),
    packaged: app.isPackaged,
  });
  if (settingsError) {
    diagnostics.record({
      type: "operation",
      name: "startup-degraded",
      outcome: "failed",
      code: "config_unreadable",
    });
  }
  const recallCoordinator = diagnostics.createRecallCoordinator({
    onChange: () => publish(),
  });
  void diagnostics
    .readPreviousRunRecall(diagnosticsRoots)
    .then((signal) => {
      recallCoordinator.setOffline(signal);
    })
    .catch(() => {});
  diagnostics.startCrashReporter({ app, crashReporter });
  registerDesktopShell(app, diagnostics);

  const guiRoot = app.isPackaged
    ? join(process.resourcesPath, "areal-gui")
    : resolve(__dirname, "../../../renderer/dist");
  // 仅非打包开发态允许接入本机回环 Vite HMR 服务，打包产物永远固定为 areal-ui://app/。
  const rawDevUrl = !app.isPackaged ? process.env.AREAL_GUI_DEV_URL?.trim() : undefined;
  const rendererUrl =
    rawDevUrl && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/?$/.test(rawDevUrl)
      ? rawDevUrl.endsWith("/")
        ? rawDevUrl
        : `${rawDevUrl}/`
      : "areal-ui://app/";

  const bundleGuard = createBundleGuard({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
  });

  /** @type {import("./snapshots/DesktopSnapShots.js").DesktopSnapShots|undefined} */
  let snapShots;
  /** @type {InstanceType<typeof SharedCoreBackend>|undefined} */
  let backend;
  /** @type {Awaited<ReturnType<typeof setupUpdater>>|undefined} */
  let updates;
  let themeId = "system";

  /** @type {ReturnType<typeof createQuitCoordinator>} */
  let quitCoordinator;
  /** @type {ReturnType<typeof createWindowController>} */
  let windowController;

  const checkStaleBundle = () => {
    const handedOff = bundleGuard.triggerRelaunchIfReplaced({
      isBusy: () => quitCoordinator.isBusy(),
      requestRelaunchQuit: (execPath) => quitCoordinator.requestRelaunchQuit(execPath),
    });
    if (handedOff) windowController.invalidateNavigationGeneration();
    return handedOff;
  };

  windowController = createWindowController({
    BrowserWindow,
    diagnostics,
    sendDesktopEvent,
    preloadPath: join(__dirname, "preload.cjs"),
    rendererUrl,
    isQuitting: () => quitCoordinator.isQuitting(),
    isExitReady: () => quitCoordinator.isExitReady(),
    hasActiveQuitPhase: () => quitCoordinator.hasActiveQuitPhase(),
    shouldPreventUnload: (contents) => quitCoordinator.shouldPreventUnload(contents),
    onBeforeReveal: checkStaleBundle,
    onDidFailLoad: checkStaleBundle,
    onWindowBlur: () => snapShots?.setSnapShotShortcutSuppressed(false),
    onRendererReset: () => snapShots?.setSnapShotShortcutSuppressed(false),
    onReportLifecycleError: (error) => backend?.reportLifecycleError(error),
  });

  const { showMessageBox, showOpenDialog, showSaveDialog } = desktopDialogs(() =>
    windowController.getWindow(),
  );

  quitCoordinator = createQuitCoordinator({
    app,
    dialog,
    diagnostics,
    showMessageBox,
    confirmHostStop,
    sendDesktopEvent,
    getWindow: () => windowController.getWindow(),
    rendererUrl,
    isRendererAlive: () => windowController.isRendererAlive(),
    isRendererResponsive: () => windowController.isRendererResponsive(),
    hasPreloadFailed: () => windowController.hasPreloadFailed(),
    isPreloadActive: () => windowController.isPreloadActive(),
    revealWindow: (opts) => windowController.revealWindow(opts),
    announceWindowOpened: () => windowController.announceWindowOpened(),
    settleWindow: windowController.settleWindow,
    beforePackageRelease: () => snapShots?.suspendForInstall(),
    afterPackageReleaseCanceled: () => snapShots?.resumeAfterInstall(),
    getBackend: () => backend,
  });

  const collectHostDiagnostics = () =>
    backend ? backend.collectHostDiagnostics() : Promise.resolve(null);
  const bugReports = new (require("./bug-reports.cjs").BugReports)({
    root: join(applicationOwner.profile, "bug-reports"),
    collect: async () =>
      diagnostics.collect({
        ...diagnosticsRoots,
        hostDiagnostics: await collectHostDiagnostics().catch(() => null),
        coreRoot: cfg.serviceHome(app),
      }),
    normalizeImage: (data) => normalizeNativeImage(data, nativeImage),
  });
  const exportDiagnostics = () =>
    saveDiagnostics(app, diagnosticsRoots, showSaveDialog, collectHostDiagnostics);
  const stopAndQuitFromMenu = () => {
    void quitCoordinator.requestStopAndQuit().catch((error) => {
      backend?.reportLifecycleError(error);
      windowController.revealWindow();
    });
  };
  const menuBar = new MenuBar(() => {
    if (windowController.isStartupPresented()) windowController.revealWindow();
  }, stopAndQuitFromMenu);
  app.on("will-quit", () => menuBar?.close());

  /** @type {(import("@areal/workbench/desktop-contract").NotificationTarget & {id:number})|null} */
  let notificationTarget = null;
  let notificationSequence = 0;
  const acceptNotice = nativeNotificationDelivery();
  /** @param {unknown} target */
  function openNotificationTarget(target) {
    const parsed = readNotificationTarget(target);
    if (!parsed) return;
    notificationTarget = { ...parsed, id: ++notificationSequence };
    const window = windowController.getWindow();
    if (!window || window.isDestroyed()) return;
    if (windowController.isStartupPresented()) windowController.revealWindow();
    sendDesktopEvent(window.webContents, "areal-core:notification-open");
  }
  const themes = loadThemes();
  app.on("second-instance", () => windowController.revealWindow());

  function theme() {
    return desktopTheme(themes, themeId, nativeTheme.shouldUseDarkColors);
  }

  let publishPending = false;
  let hostActivityPending = false;
  let hostActivityRefreshedAt = 0;
  function refreshHostMenu() {
    const updateItem = Menu.getApplicationMenu()?.getMenuItemById("host-runtime-update");
    if (updateItem && backend) {
      const offer = backend.runtimeUpdate;
      updateItem.enabled = !!offer && !backend.restarting && !quitCoordinator.isBusy();
      updateItem.label = offer
        ? nativeText("host.restartUpgrade") + " " + offer.version + "…"
        : backend.desktopOwner.target?.appRunId
          ? nativeText("host.originalOwner")
          : backend.desktopOwner.target?.version
            ? nativeText("host.version") + " " + backend.desktopOwner.target.version
            : nativeText("host.versionPending");
    }
    const item = Menu.getApplicationMenu()?.getMenuItemById("shared-host-activity");
    if (
      !backend ||
      !item ||
      quitCoordinator.isQuitting() ||
      hostActivityPending ||
      Date.now() - hostActivityRefreshedAt < 5000
    )
      return;
    hostActivityPending = true;
    void backend
      .readHostActivity()
      .catch(() => null)
      .then((activity) => {
        item.label = hostActivityLabel(activity);
      })
      .finally(() => {
        hostActivityPending = false;
        hostActivityRefreshedAt = Date.now();
      });
  }

  let diagnosticTopology = "";
  /** @type {Promise<unknown>|undefined} */
  let networkRefresh;
  let appliedNetworkPolicyKey = "";
  const networkPolicyCoordinator = createDesktopNetworkPolicyCoordinator(
    desktopNetworkSessions,
    (status) => {
      if (status.blocked && status.code) {
        console.error("Desktop network policy degraded; external network blocked", status.code);
        diagnostics.record({
          type: "operation",
          name: "network-policy",
          outcome: "failed",
          code: status.code,
        });
      }
      publish();
    },
  );
  /**
   * @param {ReturnType<typeof readShellPreferences>|Record<string, unknown>|undefined} nextSettings
   * @param {{configUnreadable?: boolean, unreadableMessage?: string}} [meta]
   */
  async function syncDesktopNetworkPolicies(nextSettings, meta) {
    const pending = networkPolicyCoordinator.apply(nextSettings ?? {}, meta);
    networkRefresh = pending;
    return pending;
  }
  async function retryDesktopNetworkPolicies() {
    // 优先重读本机启动偏好（支持用户就地修复配置文件或 CA 证书后立刻生效），
    // 若磁盘文件仍不可读，仅当 Host 已返回经验证的权威网络配置时才允许放行。
    try {
      const diskSettings = readShellPreferences(app.getPath("userData"), cfg.hostHome(app));
      settingsError = undefined;
      appliedNetworkPolicyKey = JSON.stringify({
        httpProxy: diskSettings?.httpProxy ?? "",
        httpProxyNoProxy: diskSettings?.httpProxyNoProxy ?? "",
        httpProxyCaCertPath: diskSettings?.httpProxyCaCertPath ?? "",
      });
      const result = await syncDesktopNetworkPolicies(diskSettings ?? {});
      publish();
      return result;
    } catch (diskError) {
      const current = backend?.snapshot();
      if (current?.connection?.state === "ready" && current.networkSettingsVerified === true) {
        const authoritativeSettings = current.library.settings;
        settingsError = undefined;
        appliedNetworkPolicyKey = JSON.stringify({
          httpProxy: authoritativeSettings.httpProxy,
          httpProxyNoProxy: authoritativeSettings.httpProxyNoProxy,
          httpProxyCaCertPath: authoritativeSettings.httpProxyCaCertPath,
        });
        const result = await syncDesktopNetworkPolicies(authoritativeSettings);
        publish();
        return result;
      }
      settingsError = diskError;
      appliedNetworkPolicyKey = "__unreadable__";
      const result = await syncDesktopNetworkPolicies(
        {},
        {
          configUnreadable: true,
          unreadableMessage:
            "桌面启动偏好（electron-shell-prefs.json）仍不可读，已保持拦截外部连接；请先修复后再重试。",
        },
      );
      publish();
      return result;
    }
  }
  function desktopSnapshot() {
    if (!backend) throw new Error(nativeText("lifecycle.preparing"));
    const state = backend.snapshot();
    const topology = {
      type: /** @type {const} */ ("service-topology"),
      state: state.connection?.state,
    };
    const topologyKey = JSON.stringify(topology);
    if (diagnosticTopology !== topologyKey) {
      diagnosticTopology = topologyKey;
      diagnostics.record(topology);
    }
    // Wait for the authoritative saved Library before applying the default.
    // A temporary disconnect must not reset the native preference.
    if (
      state.connection?.state === "ready" &&
      state.networkSettingsVerified &&
      !quitCoordinator.isQuitting()
    ) {
      menuBar?.sync(state.library.settings.showInMenuBar);
      void Promise.resolve()
        .then(() => snapShots?.configure(state.library.settings.snapShot))
        .catch((error) => {
          console.error("SnapShots settings failed", error);
          diagnostics.record({
            type: "operation",
            name: "snapshots",
            outcome: "failed",
            code: "SNAPSHOT_DEGRADED",
          });
        });
      const nextNetKey = JSON.stringify({
        httpProxy: state.library.settings.httpProxy,
        httpProxyNoProxy: state.library.settings.httpProxyNoProxy,
        httpProxyCaCertPath: state.library.settings.httpProxyCaCertPath,
      });
      if (appliedNetworkPolicyKey !== nextNetKey) {
        appliedNetworkPolicyKey = nextNetKey;
        settingsError = undefined;
        void syncDesktopNetworkPolicies(state.library.settings).catch((error) =>
          console.error("Desktop network policy refresh failed", error),
        );
      }
      void updates?.setChannel(state.library.settings.betaUpdates);
    }
    return {
      ...state,
      menuBar: menuBar?.snapshot() ?? null,
      networkPolicy: networkPolicyCoordinator.snapshot(),
    };
  }

  function workbenchVisible() {
    const window = windowController.getWindow();
    return Boolean(
      window &&
      !window.isDestroyed() &&
      window.isVisible() &&
      !window.isMinimized() &&
      (process.platform !== "darwin" || !app.isHidden()),
    );
  }

  function nativeState() {
    const snapshot = desktopSnapshot();
    const settings = snapshot.library.settings;
    return {
      windowVisible: workbenchVisible(),
      verifiedDesktopHost: snapshot.verifiedDesktopHost,

      connection: snapshot.connection,
      desktopCapabilities: snapshot.desktopCapabilities,
      serviceSummary: snapshot.serviceSummary,
      lifecycle: snapshot.lifecycle,
      menuBar: snapshot.menuBar,
      networkPolicy: snapshot.networkPolicy,
      diagnosticsRecall: recallCoordinator.getState(),
      library: {
        settings: {
          httpProxy: settings.httpProxy,
          httpProxyNoProxy: settings.httpProxyNoProxy,
          httpProxyCaCertPath: settings.httpProxyCaCertPath,
        },
      },
    };
  }

  function publish() {
    refreshHostMenu();
    if (publishPending) return;
    publishPending = true;
    setImmediate(() => {
      publishPending = false;
      if (!backend) return;
      // 原生偏好随 Host 更新，即使窗口已关闭或恢复页尚未订阅。
      const snapshot = nativeState();
      windowController.publishNativeState(() => snapshot);
    });
  }

  app
    .whenReady()
    .then(() =>
      diagnostics.withOperation(
        "startup",
        {},
        async () => {
          startupTraceMain.advance("upgrade");
          const { prepareStartup } = /** @type {typeof import("./repair-mode.js")} */ (
            require("./generated/repair-mode.cjs")
          );
          const serviceOptions = await prepareStartup({
            app,
            dialog,
            cfg,
            settingsError,
            setupUpdater,
            retryNetworkPolicy: retryDesktopNetworkPolicies,
            releasePackage: require("../update/package-users.cjs").releasePackageForInstall,
          });
          if (!serviceOptions) return;
          app.on("before-quit", quitCoordinator.handleBeforeQuit);
          startupTraceMain.advance("snapshots");
          snapShots = startSnapShots({
            window: () => windowController.getWindow() ?? null,
            revealWindow: () => windowController.revealWindow(),
            trusted: windowController.trusted,
          });
          startupTraceMain.advance("network_policy");
          if (settingsError) {
            // 启动偏好损坏时保持网络策略降级（阻断外部连接），避免未校验配置放行外连。
            appliedNetworkPolicyKey = "__unreadable__";
            await syncDesktopNetworkPolicies(
              {},
              {
                configUnreadable: true,
                unreadableMessage:
                  "桌面启动偏好（electron-shell-prefs.json）损坏或不可读，已阻断外部连接；请先在设置中修复后再重试。",
              },
            );
          } else {
            appliedNetworkPolicyKey = JSON.stringify({
              httpProxy: startupSettings?.httpProxy ?? "",
              httpProxyNoProxy: startupSettings?.httpProxyNoProxy ?? "",
              httpProxyCaCertPath: startupSettings?.httpProxyCaCertPath ?? "",
            });
            await syncDesktopNetworkPolicies(startupSettings ?? {});
          }
          startupTraceMain.advance("protocol_setup");
          const { registerHostTicket } = /** @type {typeof import('../ipc/host-ticket')} */ (
            require("../ipc/generated/host-ticket.cjs")
          );
          const windowLeases = registerHostTicket({
            parent: () => serviceBackend.nativeParent(),
            waitForOwner: () => serviceBackend.waitForHostTicketOwner(),
            assertOwned: (client) => serviceBackend.desktopOwner.assertOwned(client),
            trusted: windowController.trusted,
          });
          if (process.platform === "darwin")
            app.dock?.setIcon(join(__dirname, "../../assets/icon-1024.png"));
          registerUiProtocol(guiRoot);
          startupTraceMain.finish("ok");

          const serviceBackend = new SharedCoreBackend({
            windowLeases,
            app,
            ...serviceOptions,
            applicationOwner,
            canStartHost: bundleGuard.canStartHost,
            showMessageBox,
            onChange: publish,
            onConnected: (connected) => {
              const target = connected.desktopOwner.target;
              void connected.checkRuntimeUpdate(app.getVersion()).catch((error) => {
                if (connected.desktopOwner.target === target) connected.reportLifecycleError(error);
              });
            },
            onNotification: (notice) => {
              const window = windowController.getWindow();
              if (!backend || !window || window.isDestroyed() || quitCoordinator.isQuitting())
                return;
              const delivery = acceptNotice(
                notice,
                backend.snapshot().library.settings,
                window.isFocused(),
              );
              if (delivery)
                showCoreNotification(Notification, window, delivery, openNotificationTarget);
            },
          });
          backend = serviceBackend;
          let connectedOnce = false;
          const connectBackend = async () => {
            // 用户显式打开桌面时恢复后台，后续自动重连尊重会话内的停止意图。
            await serviceBackend.init({ automatic: connectedOnce });
            if (serviceBackend.status.connected) {
              connectedOnce = true;
              void serviceBackend
                .readHostHealthSummary()
                .then((summary) => {
                  if (summary && typeof summary === "object") {
                    recallCoordinator.setOnline(summary);
                  }
                })
                .catch(() => {});
            }
          };

          let recoveryPending = 0;
          const installBlocked = () => {
            const lifecycle = serviceBackend.snapshot().lifecycle;
            const unsettled =
              (lifecycle && "phase" in lifecycle && lifecycle.phase === "admissionUnconfirmed") ||
              lifecycle?.operations?.some(
                (operation) => !["completed", "blocked"].includes(operation.phase),
              );
            return recoveryPending > 0 || unsettled;
          };
          const recoverInstall = async () => {
            recoveryPending++;
            try {
              await confirmHostStop(serviceBackend, (options) => showMessageBox(options));
            } finally {
              recoveryPending--;
              if (recoveryPending === 0 && updates?.state().status === "deferred")
                void updates.install();
            }
          };
          const updater = (updates = setupUpdater({
            recoverInstall,
            // 本端准备与包占用检查已经完成。原生交接结果不明时只退出，不与 Squirrel 争抢重启。
            recoverAfterInstallFailure: async () => {
              if (quitCoordinator.isExitReady()) app.quit();
            },
            waitForNetwork: async () => {
              await networkRefresh;
            },
            hasWork: () => installBlocked() || serviceBackend.hasUpdateWork(),
            onState: (state, blockers) => {
              const blocked = state?.diagnosticCode === "LIFECYCLE_BLOCKED";
              if (state?.status === "error" || blocked) {
                diagnostics.record({
                  type: "operation",
                  name: "updater",
                  outcome: "failed",
                  code: blocked ? "LIFECYCLE_BLOCKED" : "UPDATER_ERROR",
                  blockers,
                });
              }
              const window = windowController.getWindow();
              if (window && !window.isDestroyed())
                sendDesktopEvent(window.webContents, "areal-core:update-changed", state);
            },
            prepareInstall: async () => {
              if (quitCoordinator.isBusy() || installBlocked())
                throw Object.assign(new Error(nativeText("lifecycle.activeWork")), {
                  code: "LIFECYCLE_BLOCKED",
                });
              const result = await quitCoordinator.requestQuit("install");
              if ("canceled" in result && result.canceled)
                throw Object.assign(new Error(nativeText("lifecycle.installCanceled")), {
                  code: "INSTALL_DISMISSED",
                });
              if (
                !("clientQuitPrepared" in result) ||
                !result.clientQuitPrepared ||
                !result.packageUsersReleased ||
                typeof result.hostStopped !== "boolean"
              )
                throw Object.assign(new Error(nativeText("lifecycle.installCanceled")), {
                  code: "LIFECYCLE_BLOCKED",
                });
              return result;
            },
          }));

          const requestStopService = () => confirmHostStop(serviceBackend, showMessageBox);

          registerDesktopIpcHandlers({
            app,
            shell,
            nativeTheme,
            diagnostics,
            handleDesktopIpc,
            onDesktopIpc,
            sendDesktopEvent,
            windowController,
            quitCoordinator,
            serviceBackend,
            bugReports,
            exportDiagnostics,
            showMessageBox,
            showOpenDialog,
            showSaveDialog,
            nativeState,
            getNotificationTarget: () => notificationTarget,
            consumeNotificationTarget: (id) => {
              if (notificationTarget?.id === id) notificationTarget = null;
            },
            themes,
            getTheme: theme,
            setThemeId: (id) => {
              themeId = id;
            },
            requestStopService,
            updater,
            recoverInstall,
            retryNetworkPolicy: retryDesktopNetworkPolicies,
          });

          Menu.setApplicationMenu(
            Menu.buildFromTemplate([
              {
                label: "AReaL Harness",
                submenu: [
                  { role: "about" },
                  { label: "检查更新…", click: () => void updater.check(true) },
                  {
                    label: "导出诊断包…",
                    click: async () => {
                      try {
                        await exportDiagnostics();
                      } catch {
                        dialog.showErrorBox(
                          nativeText("diagnostics.saveFailedTitle"),
                          nativeText("diagnostics.retryLocation"),
                        );
                      }
                    },
                  },
                  {
                    id: "shared-host-activity",
                    label: nativeText("host.unknown"),
                    enabled: false,
                  },
                  {
                    id: "host-runtime-update",
                    label: nativeText("host.versionPending"),
                    enabled: false,
                    click: () => {
                      if (!quitCoordinator.isBusy())
                        void serviceBackend
                          .restartHost()
                          .catch((error) => serviceBackend.reportLifecycleError(error));
                    },
                  },
                  {
                    id: "host-stop-and-quit",
                    label: nativeText("host.stopAndQuitMenu"),
                    click: () =>
                      void quitCoordinator
                        .requestStopAndQuit()
                        .catch((error) => serviceBackend.reportLifecycleError(error)),
                  },
                  { type: "separator" },
                  {
                    label: "退出 AReaL Harness",
                    accelerator: "CmdOrCtrl+Q",
                    click: () => app.quit(),
                  },
                ],
              },
              ...(process.platform === "darwin"
                ? /** @type {Electron.MenuItemConstructorOptions[]} */ ([
                    {
                      role: "fileMenu",
                      submenu: [{ role: "close", accelerator: "CmdOrCtrl+W" }],
                    },
                  ])
                : []),
              { role: "editMenu" },
              { role: "viewMenu" },
              { role: "windowMenu" },
            ]),
          );

          // 先启动后台初始化（与窗口创建并行），避免等待 createWindow 同步阶段之后才触发依赖与指纹检查。
          /** @type {Promise<Electron.BrowserWindow> | undefined} */
          let windowLoaded;
          const serviceStarted = (async () => {
            const trace = startupTrace("gui.backend_init");
            trace.advance("initialize");
            try {
              await connectBackend();
              await windowLoaded;
              trace.advance("initial_project");
              if (serviceBackend.status.connected && process.env.AREAL_CORE_WORKSPACE)
                await serviceBackend.addProject(process.env.AREAL_CORE_WORKSPACE);
              trace.finish(serviceBackend.status.connected ? "ok" : "skipped");
            } catch (error) {
              trace.finish("error", error);
            } /* 错误由后台连接快照展示，用户显式重试。 */
            publish();
          })();

          windowLoaded = windowController.createWindow();
          let createdWindow;
          try {
            createdWindow = await windowLoaded;
          } catch (error) {
            // 首次加载失败时先消费 bundleGuard 与 quitCoordinator 结果，避免在重拉清理完成前 app.exit(1)。
            const recovery = await bundleGuard.recoverStartupLoadFailure({
              isBusy: () => quitCoordinator.isBusy(),
              isExitReady: () => quitCoordinator.isExitReady(),
              getPendingQuit: () => quitCoordinator.getQuitAttempt()?.promise ?? null,
              requestRelaunchQuit: (execPath) => quitCoordinator.requestRelaunchQuit(execPath),
            });
            if (recovery === "handled") return false;
            if (recovery === "retry") {
              const existing = windowController.getWindow();
              if (existing && !existing.isDestroyed()) {
                await existing.loadURL(rendererUrl);
                createdWindow = existing;
              } else {
                throw error;
              }
            } else {
              throw error;
            }
          }
          // macOS 遮挡窗口时可能不发 show/hide，复用菜单对账，避免额外轮询。
          /** @type {boolean | undefined} */
          let lastVisible;
          const refreshWindow = () => {
            const visible = workbenchVisible();
            if (visible === lastVisible) return refreshHostMenu();
            lastVisible = visible;
            diagnostics.setWorkbenchVisible(visible);
            publish();
          };
          const menuTimer = setInterval(refreshWindow, 5000);
          createdWindow
            .on("show", refreshWindow)
            .on("focus", refreshWindow)
            .on("blur", refreshWindow)
            .on("hide", refreshWindow)
            .on("minimize", refreshWindow)
            .on("restore", refreshWindow)
            .once("closed", refreshWindow);
          // 应用隐藏时窗口可能收不到事件，监听本进程的 macOS 通知。
          const observers =
            process.platform === "darwin"
              ? ["NSApplicationDidHideNotification", "NSApplicationDidUnhideNotification"].map(
                  (name) => systemPreferences.subscribeLocalNotification(name, refreshWindow),
                )
              : [];
          app.once("will-quit", () => {
            clearInterval(menuTimer);
            for (const id of observers) systemPreferences.unsubscribeLocalNotification(id);
          });
          refreshWindow();
          await serviceStarted;
          refreshWindow();
          return !createdWindow.isDestroyed() && serviceBackend.status.connected;
        },
        (ready) => (ready ? "ok" : "unknown"),
      ),
    )
    .catch((error) => {
      startupTraceMain.finish("error", error);
      if (quitCoordinator.isExitReady()) return;
      if (error.code !== "STARTUP_CANCELLED") {
        console.error(error);
        dialog.showErrorBox(nativeText("gui.startupFailed"), error.message);
      }
      diagnostics.record({
        type: "exit-requested",
        exitCode: error.code === "STARTUP_CANCELLED" ? 0 : 1,
      });
      app.exit(error.code === "STARTUP_CANCELLED" ? 0 : 1);
    });

  app.on("activate", () => windowController.revealWindow());
  app.on("window-all-closed", () => {});
}

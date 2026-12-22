import { readShellRequest } from "../../../packages/workbench/client/shell-ipc.js";
import type { ShellRequests } from "../../../packages/workbench/client/shell-ipc.js";
import type {
  App,
  MessageBoxOptions,
  MessageBoxReturnValue,
  NativeTheme,
  OpenDialogOptions,
  OpenDialogReturnValue,
  SaveDialogOptions,
  SaveDialogReturnValue,
  Shell,
} from "electron";
import { realpath, stat } from "node:fs/promises";
import type { createQuitCoordinator } from "./quit-coordinator.js";
import type { createWindowController } from "./window-controller.js";

const { desktopError } =
  require("@areal/workbench/desktop-contract") as typeof import("@areal/workbench/desktop-contract");
const { modelRecord } =
  require("@areal/workbench/core-model-contract") as typeof import("@areal/workbench/core-model-contract");
const { setNativeLocale, nativeText } =
  require("@areal/workbench/node/native-i18n") as typeof import("@areal/workbench/node/native-i18n");
const { fileOpen } = require("../file-open.cjs") as typeof import("./file-open.cjs");
const { PluginArchives } =
  require("../plugin-archives.cjs") as typeof import("./plugin-archives.cjs");

export interface DesktopIpcHandlerDeps {
  app: App;
  shell: Shell;
  nativeTheme: NativeTheme;
  cfg: typeof import("./service-config.cjs");
  diagnostics: typeof import("@areal/workbench/node/diagnostics");
  handleDesktopIpc: typeof import("./desktop-ipc.cjs").handleDesktopIpc;
  onDesktopIpc: typeof import("./desktop-ipc.cjs").onDesktopIpc;
  sendDesktopEvent: typeof import("./desktop-ipc.cjs").sendDesktopEvent;
  windowController: ReturnType<typeof createWindowController>;
  quitCoordinator: ReturnType<typeof createQuitCoordinator>;
  serviceBackend: InstanceType<typeof import("./service-client.cjs").SharedCoreBackend>;
  bugReports: InstanceType<typeof import("./bug-reports.cjs").BugReports>;
  exportDiagnostics: () => Promise<unknown>;
  showMessageBox: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>;
  showOpenDialog: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>;
  showSaveDialog: (options: SaveDialogOptions) => Promise<SaveDialogReturnValue>;
  nativeState: () => unknown;
  getNotificationTarget: () =>
    | (import("@areal/workbench/desktop-contract").NotificationTarget & { id: number })
    | null;
  consumeNotificationTarget: (id: unknown) => void;
  themes: ReturnType<typeof import("../themes").loadThemes>;
  getTheme: () => unknown;
  setThemeId: (id: string) => void;
  requestStopService: () => Promise<unknown>;
  updater: ReturnType<typeof import("../update/electron.cjs").setupUpdater>;
  recoverInstall: () => Promise<void>;
  retryNetworkPolicy?: () => Promise<unknown>;
}

/**
 * 集中注册桌面端特权 IPC 通道，保持每个通道的 sender 鉴权、参数校验和退出门禁边界清晰可见。
 */
export function registerDesktopIpcHandlers(deps: DesktopIpcHandlerDeps) {
  const {
    app,
    shell,
    nativeTheme,
    cfg,
    diagnostics,
    handleDesktopIpc,
    onDesktopIpc,
    sendDesktopEvent,
    windowController,
    quitCoordinator,
    serviceBackend,
    bugReports,
    exportDiagnostics,
    showOpenDialog,
    showSaveDialog,
    nativeState,
    getNotificationTarget,
    consumeNotificationTarget,
    themes,
    getTheme,
    setThemeId,
    requestStopService,
    updater,
    recoverInstall,
    retryNetworkPolicy,
  } = deps;

  const { trusted, trustedSender } = windowController;

  handleDesktopIpc("areal-core:notification-target", (event) => {
    trusted(event);
    return getNotificationTarget();
  });

  handleDesktopIpc("areal-core:notification-consumed", (event, id) => {
    trusted(event);
    consumeNotificationTarget(id);
  });

  handleDesktopIpc("areal-core:archive-gui-data", async (event, ...args) => {
    trusted(event);
    if (args.length) throw new Error("Unexpected archive arguments");
    await serviceBackend.archiveGuiData();
  });

  handleDesktopIpc("areal-core:install-command-line-tools", async (event) => {
    trusted(event);
    if (
      serviceBackend.connectionState.state !== "unavailable" ||
      !modelRecord(serviceBackend.connectionState.prerequisite) ||
      serviceBackend.connectionState.prerequisite.kind !== "macos-command-line-tools"
    ) {
      return { started: false, message: nativeText("prerequisite.installUnavailable") };
    }
    const { requestCommandLineToolsInstallation } =
      require("../host-prerequisites.cjs") as typeof import("./host-prerequisites.cjs");
    const result = await requestCommandLineToolsInstallation();
    trusted(event);
    return result;
  });

  // 传入 thunk，确保 trusted(event) 通过后才执行 nativeState() 及其副作用。
  handleDesktopIpc("areal-core:native-state", (event) =>
    windowController.subscribeNativeState(event, nativeState),
  );

  handleDesktopIpc("areal-core:present-ready", (event) => {
    trusted(event);
    windowController.markPresentReady();
  });

  handleDesktopIpc("areal-core:theme", (event, id) => {
    trusted(event);
    if (id !== undefined) {
      if (typeof id !== "string" || (id !== "system" && !themes.some((item) => item.id === id)))
        throw new Error(nativeText("gui.unknownTheme"));
      setThemeId(id);
    }
    return getTheme();
  });

  nativeTheme.on("updated", () => {
    const window = windowController.getWindow();
    if (window && !window.isDestroyed())
      sendDesktopEvent(window.webContents, "areal-core:theme-changed", getTheme());
  });

  handleDesktopIpc("areal-core:choose-project-directory", async (event) => {
    trusted(event);
    const result = await showOpenDialog({
      title: nativeText("picker.project"),
      properties: ["openDirectory"],
    });
    if (result.canceled) return null;
    const path = await realpath(result.filePaths[0]);
    if (!(await stat(path)).isDirectory()) throw new Error(nativeText("picker.existingDirectory"));
    trusted(event);
    return path;
  });

  handleDesktopIpc("areal-core:choose-task-directory", async (event) => {
    trusted(event);
    const result = await showOpenDialog({
      title: nativeText("picker.taskDirectory"),
      properties: ["openDirectory"],
    });
    if (result.canceled) return null;
    const cwd = await realpath(result.filePaths[0]);
    if (!(await stat(cwd)).isDirectory()) throw new Error(nativeText("picker.existingDirectory"));
    trusted(event);
    return { cwd };
  });

  handleDesktopIpc("areal-core:choose-projectless-directory", async (event) => {
    trusted(event);
    const result = await showOpenDialog({
      title: nativeText("picker.projectlessDirectory"),
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled) return null;
    trusted(event);
    return serviceBackend.command("projectless", {
      operation: "directory",
      path: result.filePaths[0],
    });
  });

  // 登录授权页等外部链接只交给系统浏览器；只放行 https 与本机回环 http。
  handleDesktopIpc("areal-core:open-external", async (event, url) => {
    trusted(event);
    const target = new URL(String(url));
    if (
      target.protocol !== "https:" &&
      !(
        target.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)
      )
    )
      throw new Error(nativeText("auth.unsupportedUrl"));
    await shell.openExternal(target.href);
  });

  handleDesktopIpc("areal-core:file-open", async (event, request) => {
    trusted(event);
    return fileOpen(
      {
        backend: serviceBackend,
        shell,
        home: app.getPath("home"),
        authorize: () => trusted(event),
        chooseSave: (options) => showSaveDialog(options),
      },
      request,
    );
  });

  const pluginArchives = new PluginArchives({
    backend: serviceBackend,
    choose: (options) => showOpenDialog(options),
  });

  function shellHandler<N extends keyof ShellRequests>(
    name: N,
    run: (params: ShellRequests[N], authorize: () => void) => Promise<unknown>,
  ) {
    return async (event: Electron.IpcMainInvokeEvent, raw: unknown) => {
      const authorize = () => trusted(event);
      authorize();
      const started = performance.now();
      let outcome: "ok" | "failed" = "failed";
      try {
        const value = await run(readShellRequest(name, raw), authorize);
        authorize();
        outcome = "ok";
        return { ok: true, value };
      } catch (error) {
        return { ok: false, error: desktopError(error) };
      } finally {
        diagnostics.record({
          type: "command-complete",
          command: name,
          outcome,
          durationMs: Math.round(performance.now() - started),
        });
      }
    };
  }
  handleDesktopIpc(
    "areal-core:bug-report",
    shellHandler("bugReport", async (params, authorize) => {
      if (params.operation !== "export") return bugReports.command(params);
      const report = await bugReports.read(params.id);
      const result = await showSaveDialog({
        defaultPath: `areal-bug-${report.id}.json`,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      authorize();
      if (result.canceled || !result.filePath) return { canceled: true };
      await (require("../bug-reports.cjs") as typeof import("./bug-reports.cjs")).exportReport(
        result.filePath,
        report,
      );
      return { path: result.filePath };
    }),
  );
  handleDesktopIpc(
    "areal-core:export-diagnostics",
    shellHandler("exportDiagnostics", exportDiagnostics),
  );
  handleDesktopIpc(
    "areal-core:reveal-provider-key",
    shellHandler("revealProviderKey", async (params, authorize) => {
      return (
        require("../../ipc/generated/provider-key.cjs") as typeof import("../ipc/provider-key.js")
      ).revealProviderKey(
        {
          home: cfg.serviceOptions(app).hostHome,
          assertOwned: (client) => serviceBackend.desktopOwner.assertOwned(client),
          profile: app.getPath("userData"),
          trusted: authorize,
        },
        params,
      );
    }),
  );
  handleDesktopIpc(
    "areal-core:plugin-archive",
    shellHandler("pluginArchive", (params, authorize) => pluginArchives.command(params, authorize)),
  );

  handleDesktopIpc(
    "areal-core:terminal-process",
    shellHandler("terminalProcess", async (params) =>
      params.operation === "owns"
        ? serviceBackend.guiTerminals.has(params.id)
        : serviceBackend.terminalProcess(params),
    ),
  );
  handleDesktopIpc(
    "areal-core:host-installation",
    shellHandler("hostInstallation", (params) =>
      serviceBackend.hostInstallation(params.operation, requestStopService),
    ),
  );
  handleDesktopIpc(
    "areal-core:host-lifecycle",
    shellHandler("hostLifecycle", async (params) => {
      switch (params.operation) {
        case "start":
          await serviceBackend.init();
          return null;
        case "check":
          return serviceBackend.checkLifecycle();
        case "relaunch":
          return quitCoordinator.requestQuit("relaunch");
        case "quitInterface":
          return quitCoordinator.requestQuit();
        case "stopAndQuit":
          return quitCoordinator.requestStopAndQuit();
        case "forceQuit":
          return quitCoordinator.forceQuit();
      }
    }),
  );

  handleDesktopIpc("areal-core:update-state", (event) => {
    trusted(event);
    return updater.state();
  });

  handleDesktopIpc("areal-core:update-download", (event, action, target) => {
    trusted(event);
    void updater.perform(action, target);
    return updater.state();
  });

  handleDesktopIpc("areal-core:update-recover-resources", async (event) => {
    trusted(event);
    await recoverInstall();
    return updater.state();
  });

  handleDesktopIpc("areal-core:retry-network-policy", async (event) => {
    trusted(event);
    if (!retryNetworkPolicy) return { ok: true };
    return retryNetworkPolicy();
  });

  onDesktopIpc("areal-core:interface-locale", (event, locale) => {
    try {
      trustedSender(event);
    } catch {
      return;
    }
    setNativeLocale(locale);
  });

  onDesktopIpc("areal-core:renderer-diagnostic", (event, payload) => {
    try {
      trustedSender(event);
    } catch {
      return;
    }
    if (!modelRecord(payload)) return;
    diagnostics.record({
      type: "renderer-error",
      source: payload.source,
      level: payload.level,
      scope: payload.scope,
      errorName: payload.errorName,
      code: payload.errorCode,
      frames: payload.frames,
    });
  });

  onDesktopIpc("areal-core:window-close-decision", (event, decision) => {
    windowController.decideWindowClose(event, decision);
  });

  onDesktopIpc("areal-core:quit-decision", (event, decision) => {
    quitCoordinator.handleQuitDecision(event, decision);
  });
}

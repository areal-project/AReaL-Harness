import { execFile } from "node:child_process";
import { promisify } from "node:util";
import timers from "node:timers/promises";
import type { App, Dialog, Event as ElectronEvent } from "electron";

type Startup = {
  app: App;
  dialog: Dialog;
  cfg: typeof import("./service-config.cjs");
  settingsError: unknown;
  setupUpdater: typeof import("../update/electron.cjs").setupUpdater;
  retryNetworkPolicy: () => Promise<{ ok: boolean }>;
  releasePackage: typeof import("../update/package-users.cjs").releasePackageForInstall;
};

// 此分支没有 owner、设置或更新器。唯一的写入入口是用户另外确认的 CLI 命令。
export async function repairSpaces(app: App, dialog: Dialog) {
  const zh = app.getLocale().toLowerCase().startsWith("zh");
  const command = "areal host converge-spaces --confirm";
  const { response } = await dialog.showMessageBox({
    type: "warning",
    message: zh ? "修复模式 · 需要核对旧空间" : "Repair Mode · Check previous spaces",
    detail: zh
      ? `未启动后台。请退出旧版应用，运行 areal host converge-spaces 检查。确认要停止空闲后台、备份旧空间并使用默认目录后，运行 ${command}，然后重试。旧任务和凭据不会导入。`
      : `No backend was started. Quit older apps and run areal host converge-spaces to check. To stop idle hosts, back up previous spaces and use the default home, run ${command}, then retry. Tasks and credentials stay separate.`,
    buttons: zh ? ["退出", "重试启动"] : ["Quit", "Retry Startup"],
    defaultId: 0,
    cancelId: 0,
  });
  if (response === 1) app.relaunch();
  app.exit(0);
}

export async function prepareStartup(input: Startup) {
  const { app, cfg } = input;
  try {
    const options = cfg.serviceOptions(app);
    if (app.isPackaged)
      await promisify(execFile)(options.binary, ["--version"], {
        timeout: 10000,
        killSignal: "SIGKILL",
        maxBuffer: 4096,
      });
    return options;
  } catch (error) {
    // 子进程错误可能带有完整参数、私有路径及环境信息，仅记录固定类别。
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const category =
      code === "ENOENT"
        ? "BOOTSTRAP_MISSING"
        : code === "EACCES" || code === "EPERM" || code === "ENOEXEC"
          ? "BOOTSTRAP_EXECUTION"
          : error instanceof SyntaxError
            ? "BOOTSTRAP_RESPONSE"
            : "BOOTSTRAP_FAILED";
    console.warn("Desktop bootstrap unavailable, entering repair mode", category);
    await repair(input);
    return undefined;
  }
}

async function repair({
  app,
  dialog,
  cfg,
  setupUpdater,
  retryNetworkPolicy,
  releasePackage,
}: Startup) {
  const zh = app.getLocale().toLowerCase().startsWith("zh");
  const text = (cn: string, en: string) => (zh ? cn : en);
  let network = await retryNetworkPolicy();
  let leaving = false;
  const blockQuit = (event: ElectronEvent) => event.preventDefault();
  const allowQuit = () => app.removeListener("before-quit", blockQuit);
  const updater = setupUpdater({
    repairMode: true,
    onState: (state) => {
      if (state.status === "error") console.warn("Repair update failed", state.diagnosticCode);
    },
    hasWork: () => false,
    waitForNetwork: async () => {
      network = await retryNetworkPolicy();
      if (!network.ok) throw new Error("Desktop network policy blocked");
    },
    prepareInstall: async () => {
      const recheckPackage = await releasePackage({
        offline: true,
        repair: true,
        packaged: app.isPackaged,
        profile: app.getPath("userData"),
        home: cfg.serviceHome(app),
      });

      return {
        clientQuitPrepared: true,
        packageUsersReleased: true,
        hostStopped: false,
        recheckPackage: async () => {
          await recheckPackage();
          // 最后一次核查到原生交接之间不能再由普通退出接管。
          leaving = true;
          allowQuit();
        },
      };
    },
    recoverAfterInstallFailure: async (quitConfirmed) => {
      // 可能已有迟到安装。恢复弹窗失败时仍提供明确出口，禁止重试交接。
      leaving = true;
      allowQuit();
      if (!quitConfirmed) {
        try {
          await dialog.showMessageBox({
            type: "warning",
            message: text("修复模式", "Repair Mode"),
            detail: text(
              "安装结果尚未确认，请退出后检查版本。",
              "Installation is unconfirmed. Quit and check the version on reopening.",
            ),
            buttons: [text("退出", "Quit")],
            defaultId: 0,
            cancelId: 0,
          });
        } catch {
          console.warn("Repair confirmation unavailable");
          app.exit(1);
          return;
        }
      }
      app.quit();
    },
  });
  // 检查或下载卡住时仍可退出。等待沿用原操作，安装交接则由更新器独占。
  let pending: Promise<unknown> | undefined;
  while (!leaving) {
    if (pending) {
      const timeout = new AbortController();
      try {
        await Promise.race([
          pending,
          timers.setTimeout(4000, undefined, { signal: timeout.signal }),
        ]);
      } finally {
        timeout.abort();
      }
    }
    const state = updater.state();
    const busy = state.checking || state.downloading;
    const install = !!state.downloaded;
    const download = state.status === "available";
    const action = busy
      ? text("继续等待", "Keep Waiting")
      : install
        ? text("重启并安装更新", "Restart and Install Update")
        : download
          ? text("下载更新", "Download Update")
          : text("检查更新", "Check for Updates");
    const retry = text("重新启动", "Retry Startup");
    const quit = text("退出", "Quit");
    function description() {
      if (busy)
        return state.downloading
          ? text("正在下载更新。", "Downloading the update.")
          : text("正在检查更新。", "Checking for updates.");
      if (!state.enabled)
        return text("此版本未启用应用内更新。", "In-app updates are unavailable in this build.");
      if (!network.ok)
        return text(
          "网络设置无法应用。请检查代理和证书后重试。",
          "Check your proxy and certificate settings and try again.",
        );
      if (state.status === "deferred")
        return text(
          "无法确认安装包空闲。请关闭其他窗口或终端会话后重试。",
          "Package use could not be cleared. Close other windows or CLI sessions and retry.",
        );
      if (state.status === "error")
        return text("更新未完成，请重试。", "The update did not finish. Try again.");
      if (install)
        return text(
          "更新已下载，安装后将重新启动。",
          "The update is ready. Installing it will restart the app.",
        );
      if (download) return text("发现可用更新。", "An update is available.");
      if (state.lastCheckedAt) return text("暂未发现新版本。", "No newer update is available.");
      return text(
        "未能启动本地服务。可以检查更新或重新启动。",
        "Local startup failed. Check for updates or retry startup.",
      );
    }
    const buttons = state.enabled ? [action, retry, quit] : [retry, quit];
    const { response } = await dialog.showMessageBox({
      type: "warning",
      message: text("修复模式", "Repair Mode"),
      detail: description(),
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
    });
    if (buttons[response] === retry) {
      app.relaunch();
      app.exit(0);
      return;
    }
    if (buttons[response] !== action) {
      app.quit();
      return;
    }
    if (busy) continue;
    if (install) {
      app.on("before-quit", blockQuit);
      try {
        await updater.install();
      } finally {
        allowQuit();
      }
    } else pending = download ? updater.download() : updater.check(false, { refresh: true });
  }
}

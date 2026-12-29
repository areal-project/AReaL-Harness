// @ts-check
"use strict";
const { acquireInstallFence, admitPackageLaunch, nativeRecheck } = require("./package-users.cjs");
const desktop =
  process.platform === "darwin" && process.type === "browser" ? require("electron") : undefined;
const packagedExecutable = desktop?.app.isPackaged ? process.execPath : undefined;
if (packagedExecutable) {
  try {
    admitPackageLaunch(packagedExecutable);
  } catch {
    process.exit(75);
  }
}
const { nativeText } = require("@areal/workbench/node/native-i18n");
const { newer, validateUpdate, channelFeedUrl } = require("./config.cjs");

// 下载和摘要校验可保持后台运行；重启安装只由用户发起，Squirrel 原生准备只在本端退出准备和包占用检查后触发。
/** @typedef {'idle'|'available'|'downloading'|'ready'|'validating'|'deferred'|'installing'|'error'} UpdateStatus */
/** @typedef {{enabled:boolean,channel:'stable'|'beta',checking:boolean,lastCheckedAt?:number,checkFailed:boolean,downloading:boolean,installing:boolean,downloaded?:string,status:UpdateStatus,currentVersion:string,version?:string,percent:number|null,detail:string,diagnosticCode?:string}} UpdateState */
/** @typedef {{repairMode?:boolean,hasWork:()=>boolean|Promise<boolean>,prepareInstall:()=>Promise<unknown>,waitForNetwork?:()=>Promise<void>,recoverInstall?:()=>Promise<unknown>,recoverAfterInstallFailure?:(quitConfirmed?:boolean)=>Promise<unknown>,onState?:(state:UpdateState,blockers?:unknown)=>void}} UpdateLifecycle */
/** @param {UpdateLifecycle & {bundleExecutable?:string,updater:import('electron-updater').AppUpdater,config?:import('./config.cjs').UpdateConfig|null,version:string,platform?:NodeJS.Platform,arch?:string,notify?:(options:import('electron').MessageBoxOptions)=>Promise<import('electron').MessageBoxReturnValue>,prepareNativeInstall?:()=>Promise<void>,installedVersion?:()=>string|undefined,exitTimeoutMs?:number,log?:Pick<Console,'warn'>}} options */
function createUpdater({
  updater,
  bundleExecutable = packagedExecutable,
  config,
  version,
  platform = process.platform,
  arch = process.arch,
  notify,
  onState,
  repairMode = false,
  hasWork,
  prepareInstall,
  prepareNativeInstall,
  installedVersion,
  exitTimeoutMs = 30000,
  waitForNetwork,
  recoverInstall,
  recoverAfterInstallFailure,
  log = console,
}) {
  const enabled = !!config && platform === "darwin" && arch === "arm64";
  /** @type {NodeJS.Timeout|undefined} */
  let exitTimer;
  /** @type {number|undefined} */
  let lastCheckedAt;
  let checkFailed = false;
  /** @type {ReturnType<typeof acquireInstallFence>|undefined} */
  let fence;
  let nativeFailure = false;
  let hostStopped = false;
  let recoveryOpen = false;
  let checking = false,
    downloading = false,
    installing = false,
    installAttempt = false,
    installUnconfirmed = false,
    downloaded = /** @type {import('electron-updater').UpdateInfo|null} */ (null),
    available = /** @type {import('electron-updater').UpdateInfo|null} */ (null);
  let status = /** @type {UpdateStatus} */ ("idle"),
    percent = /** @type {number|null} */ (null),
    detail = "",
    diagnosticCode = /** @type {string|undefined} */ (undefined);
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.allowDowngrade = false;
  updater.allowPrerelease = false;
  /** @type {'stable'|'beta'} */ let channel = "stable";
  /** @type {'stable'|'beta'} */ let wanted = "stable";
  const useFeed = () =>
    enabled &&
    config &&
    updater.setFeedURL({
      provider: "generic",
      url: channelFeedUrl(config, channel),
      useMultipleRangeRequest: false,
    });
  useFeed();
  const state = () => ({
    enabled,
    channel: wanted,
    checking,
    lastCheckedAt,
    checkFailed,
    downloading,
    installing,
    downloaded: downloaded?.version,
    status,
    currentVersion: version,
    version: downloaded?.version ?? available?.version,
    percent,
    detail,
    diagnosticCode,
  });
  // 进程身份只交给主进程诊断，不能进入渲染端的更新状态。
  /** @param {unknown} [blockers] */
  const publish = (blockers) => onState?.(state(), blockers);
  /** @param {UpdateStatus} next @param {string} [code] @param {unknown} [blockers] */
  const set = (next, nextDetail = "", code, blockers) => {
    diagnosticCode = code;
    status = next;
    detail = nextDetail;
    publish(blockers);
  };
  // 更新器异常可能包含下载地址、票据或本机路径。只传递已知类别，不透传原文。
  /** @param {unknown} cause @param {string} fallback */
  const diagnose = (cause, fallback) => {
    if (cause instanceof Error && "code" in cause && cause.code === "LIFECYCLE_BLOCKED")
      return cause.code;
    const text = cause instanceof Error ? cause.message : String(cause);
    const code = /ERR_NETWORK_CHANGED/.test(text)
      ? "ERR_NETWORK_CHANGED"
      : /sha-?512|checksum/i.test(text)
        ? "UPDATE_CHECKSUM"
        : /signature/i.test(text)
          ? "UPDATE_SIGNATURE"
          : /ETIMEDOUT|ERR_TIMED_OUT/.test(text)
            ? "UPDATE_TIMEOUT"
            : fallback;
    log.warn("[areal-update]", code);
    return code;
  };
  /** @param {unknown} cause */
  const downloadFailed = (cause) =>
    set("error", "更新下载未完成，请重试。", diagnose(cause, "UPDATE_DOWNLOAD"));
  /** @param {string} message */
  const message = (message, detail = "") =>
    notify?.({ type: "info", message, detail, buttons: ["确定"] });
  /** @param {'question'|'warning'} type @param {string} message @param {string} detail @param {string[]} buttons */
  const question = (type, message, detail, buttons) =>
    notify?.({ type, message, detail, buttons, defaultId: 0, cancelId: 0 });
  async function offerDownload() {
    if (onState || !available) return state();
    const answer = await question(
      "question",
      `发现新版本 ${available.version}`,
      "是否下载更新？下载不会中断当前任务。",
      [nativeText("update.later"), "下载更新"],
    );
    if (answer?.response === 1) await download();
    return state();
  }
  updater.on("download-progress", (progress) => {
    if (!downloading) return;
    percent = Number.isFinite(progress?.percent)
      ? Math.max(0, Math.min(100, progress.percent))
      : null;
    publish();
  });
  updater.on("error", (error) => {
    if (exitTimer) void failNativeInstall(error);
    else if (downloading) downloadFailed(error);
    else diagnose(error, "UPDATE_UPDATER");
  });
  function stopObservingExit() {
    clearTimeout(exitTimer);
    exitTimer = undefined;
  }
  /** @param {Error} error */
  async function failNativeInstall(error) {
    if (installUnconfirmed) return;
    try {
      fence?.fail();
    } catch {
      log.warn("Install evidence unavailable");
    }
    stopObservingExit();
    installing = false;
    installUnconfirmed = true;
    // 超时不能取消 Squirrel，磁盘版本也不能证明没有迟到安装。保留退出门闩，不重放安装。
    nativeFailure = true;
    const code = diagnose(error, "UPDATE_INSTALL");
    set(
      "error",
      nativeText(hostStopped ? "update.stageFailed" : "update.stageUnconfirmed"),
      code,
      code === "LIFECYCLE_BLOCKED" && "blockers" in error ? error.blockers : undefined,
    );
    await showNativeRecovery();
  }
  async function showNativeRecovery() {
    if (recoveryOpen || !nativeFailure) return;
    recoveryOpen = true;
    let quitConfirmed = false;
    try {
      const diskVersion = installedVersion?.();
      const disk = diskVersion ? nativeText("update.diskVersion", { value: diskVersion }) : "";
      const recovery = await question(
        "warning",
        nativeText("update.incomplete"),
        [detail, disk].filter(Boolean).join(" "),
        repairMode
          ? [nativeText("common.quit")]
          : [nativeText("update.reopenLater"), nativeText("common.quit")],
      );
      // 修复模式没有可返回的工作台，交接不明后只能退出，不允许重试或重拉。
      quitConfirmed = recovery?.response === (repairMode ? 0 : 1);
    } catch (cause) {
      diagnose(cause, "UPDATE_RECOVERY");
    }
    try {
      if (repairMode) await recoverAfterInstallFailure?.(quitConfirmed);
      else if (quitConfirmed) await recoverAfterInstallFailure?.();
    } catch (cause) {
      diagnose(cause, "UPDATE_RECOVERY");
    } finally {
      recoveryOpen = false;
    }
  }
  async function install() {
    if (!downloaded || installing || installAttempt || installUnconfirmed || downloading)
      return state();
    installAttempt = true;
    let prepared = false;
    try {
      if (await hasWork()) {
        set("deferred", nativeText("update.busy"));
        return state();
      }
      if (!onState) {
        const answer = await question(
          "question",
          `版本 ${downloaded.version} 已下载`,
          "现在重启并安装更新？",
          [nativeText("update.later"), "重启安装"],
        );
        if (answer?.response !== 1) {
          set("deferred", "更新已下载，可在“检查更新…”中重试安装。");
          return state();
        }
      }
      installing = true;
      set("installing");
      // prepareInstall atomically closes command admission and checks activity again.
      const admission = await prepareInstall();
      if (
        !admission ||
        typeof admission !== "object" ||
        !("clientQuitPrepared" in admission) ||
        admission.clientQuitPrepared !== true ||
        !("packageUsersReleased" in admission) ||
        admission.packageUsersReleased !== true ||
        !("hostStopped" in admission) ||
        typeof admission.hostStopped !== "boolean" ||
        (repairMode &&
          (!("recheckPackage" in admission) || typeof admission.recheckPackage !== "function"))
      )
        throw Object.assign(new Error(nativeText("lifecycle.installCanceled")), {
          code: "LIFECYCLE_BLOCKED",
        });
      hostStopped = admission.hostStopped;
      prepared = true;
      set("validating");
      if (bundleExecutable) {
        fence = acquireInstallFence(bundleExecutable, downloaded.version);
        if (!("recheckPackage" in admission) || typeof admission.recheckPackage !== "function")
          throw new Error(nativeText("lifecycle.installCanceled"));
        // 首次扫描到取得围栏之间可能已有新进程打开旧包，此时尚可安全撤销。
        await admission.recheckPackage();
        desktop?.autoUpdater.once("before-quit-for-update", () => {
          try {
            fence?.takeover();
          } catch {
            log.warn("Install evidence unavailable");
          }
        });
        // Squirrel 准备阶段就可能安排退出安装，先持久化不可重试边界。
        if (prepareNativeInstall) fence.submit();
      }
      await prepareNativeInstall?.();
      // 原生校验期间其他配置可能重新打开旧包，交接前再查一次。
      if ("recheckPackage" in admission && typeof admission.recheckPackage === "function") {
        const recheck = admission.recheckPackage.bind(admission);
        if (prepareNativeInstall && bundleExecutable)
          await nativeRecheck.run(bundleExecutable, recheck);
        else await recheck();
      }
      set("installing");
      exitTimer = setTimeout(() => {
        void failNativeInstall(new Error(nativeText("update.exitTimeout")));
      }, exitTimeoutMs).unref();
      if (!prepareNativeInstall) fence?.submit();
      fence?.check();
      updater.quitAndInstall();
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (prepared) {
        await failNativeInstall(error);
        return state();
      }
      installing = false;
      if ("code" in error && error.code === "INSTALL_DISMISSED") {
        set("ready");
        return state();
      }
      if ("submissionUnknown" in error && error.submissionUnknown) {
        installUnconfirmed = true;
        set("error", nativeText("update.stopUnknown"), "UPDATE_STOP_UNKNOWN");
        return state();
      }
      const code = "code" in error && typeof error.code === "string" ? error.code : "";
      if (
        [
          "CORE_RESOURCES",
          "CORE_BUSY",
          "LIFECYCLE_BLOCKED",
          "LIFECYCLE_INCOMPLETE",
          "CONFIRMATION_STALE",
        ].includes(code)
      ) {
        set("deferred", nativeText("update.blocked"), code);
        if (!onState) {
          const answer = await question(
            "warning",
            nativeText("update.blockedTitle"),
            nativeText("update.blocked"),
            [nativeText("update.later"), nativeText("update.reviewInstall")],
          );
          if (answer?.response === 1) await recoverInstall?.();
        }
      } else if (/活动任务|其他操作|完成任务|仍有任务/.test(error.message)) {
        set("deferred", nativeText("update.busy"), "UPDATE_BUSY");
      } else {
        set("error", nativeText("update.blocked"), diagnose(error, "UPDATE_INSTALL"));
        if (!onState) await message(nativeText("update.blockedTitle"), detail);
      }
    } finally {
      installAttempt = false;
    }
    return state();
  }
  async function download() {
    if (downloaded) return install();
    if (!enabled || checking || downloading || installing) return state();
    // 首次检查失败时按钮仍走此入口；先恢复检查，发现版本后再由用户确认下载。
    if (!available) return check();
    downloading = true;
    percent = 0;
    set("downloading");
    try {
      await waitForNetwork?.();
      await updater.downloadUpdate();
      downloaded = available;
      downloading = false;
      percent = 100;
      // 界面模式下重启时机交给用户；原生菜单路径在 install() 里用对话框确认。
      if (onState) set("ready");
      else await install();
    } catch (cause) {
      downloading = false;
      downloadFailed(cause);
    }
    return state();
  }
  /** @param {boolean} [manual] @param {{background?:boolean,refresh?:boolean}} [options] 后台检查失败只记日志，不在界面上报错。 */
  async function check(manual = false, { background = false, refresh = false } = {}) {
    if (checking || downloading || installing) {
      if (manual && !onState) await message("更新操作正在进行", "请等待当前更新操作完成。");
      return state();
    }
    if (!enabled || !config) {
      if (manual)
        await message("更新不可用", "首版仅支持配置了产品更新源的 macOS Apple Silicon 安装包。");
      return state();
    }
    // 只在没有下载或安装时换频道；已下载的更新仍按原频道校验结果安装。
    if (wanted !== channel && !downloaded) {
      channel = wanted;
      available = null;
      useFeed();
      set("idle");
    }
    if (downloaded) {
      if (manual && nativeFailure) await showNativeRecovery();
      else if (manual && onState)
        await message(`版本 ${downloaded.version} 已下载`, "点击侧栏的更新图标重启安装。");
      else if (manual) await install();
      return state();
    }
    if (available && !manual && !refresh) return state();
    // 依赖会先更换内部下载目标，重新检查后只有通过校验的新结果可以下载。
    available = null;
    percent = null;
    checking = true;
    if (status === "available") set("idle");
    else publish();
    try {
      if (waitForNetwork) await waitForNetwork();
      const result = await updater.checkForUpdates().catch((error) => {
        if (wanted === channel) throw error;
        return null;
      });
      // 检查期间设置可能已改变，旧频道的结果不能成为新频道的下载目标。
      if (wanted !== channel) {
        checking = false;
        return await check(manual, { background, refresh });
      }
      lastCheckedAt = Date.now();
      checkFailed = false;
      const info = result?.updateInfo;
      if (!info || !newer(info.version, version)) {
        checking = false;
        set("idle");
        if (manual && !available)
          await message("暂未发现新版本", `当前版本 ${version}，当前更新频道尚无可用的更高版本。`);
        return state();
      }
      validateUpdate(info, channelFeedUrl(config, channel), config);
      available = info;
      checking = false;
      set("available");
      await offerDownload();
    } catch (cause) {
      const code = diagnose(cause, "UPDATE_CHECK");
      lastCheckedAt = Date.now();
      checkFailed = true;
      const reason = "暂时无法检查更新，请稍后重试。";
      if (!background) set("error", reason, code);
      if (manual) await message("更新未完成", reason);
    } finally {
      checking = false;
      publish();
    }
    return state();
  }
  /** @param {boolean} beta 来自用户设置；切换后立即检查，不降级。 */
  function setChannel(beta) {
    const next = beta ? "beta" : "stable";
    if (next === wanted) return Promise.resolve(state());
    wanted = next;
    publish();
    return enabled ? check(false, { background: true }) : Promise.resolve(state());
  }
  // 点击与主进程状态变化可能交错。旧的下载动作绝不能升级为重启或下载另一版本。
  /** @param {unknown} action @param {unknown} [target] */
  async function perform(action, target) {
    if (action === "check") return check(false, { refresh: true });
    if (action === "install" && downloaded && target === downloaded.version) return install();
    if (action === "download" && !downloaded && available && target === available.version)
      return download();
    return state();
  }
  return { check, download, install, perform, state, setChannel, stopObservingExit };
}
module.exports = { createUpdater };

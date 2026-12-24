// @ts-check
"use strict";
const { app, dialog, session, autoUpdater: nativeUpdater } = require("electron");
const { autoUpdater } = require("electron-updater");
const { readUpdateConfig } = require("./config.cjs");
const { createUpdater } = require("./controller.cjs");
const { prepareNativeInstall, installedVersion } = require("./native-ready.cjs");
// Chromium 缓存证书验证结果，关闭连接或移除验证器都不能撤销已缓存的信任。
// 仅当根证书集合变化时切换无持久化的分区，同时替换更新器实际请求使用的缓存会话。
let trust = "";
let generation = 0;
/** @param {string} fingerprints */
function sessionForTrust(fingerprints) {
  if (trust !== fingerprints) {
    autoUpdater.netSession = session.fromPartition(`electron-updater-${++generation}`, {
      cache: false,
    });
    trust = fingerprints;
  }
  return autoUpdater.netSession;
}

// 与 electron-updater 的请求执行器使用相同分区，重定向后的请求也受同一策略约束。
function desktopNetworkSessions() {
  return [
    { session: session.defaultSession },
    { session: autoUpdater.netSession, options: { sessionForTrust } },
  ];
}

// Squirrel 原生准备会安排退出安装，必须在安全停止和占用检查通过后调用。
/** @param {import('./controller.cjs').UpdateLifecycle} options */
function setupUpdater(options) {
  let config;
  try {
    config = readUpdateConfig({ packaged: app.isPackaged, resourcesPath: process.resourcesPath });
  } catch (error) {
    console.warn(
      "[areal-update] invalid configuration:",
      error instanceof Error ? error.message : String(error),
    );
  }
  const controller = createUpdater({
    ...options,
    updater: autoUpdater,
    config,
    version: app.getVersion(),
    installedVersion: app.isPackaged ? installedVersion : undefined,
    // 由控制器在安全停止之后触发原生准备，避免拒绝安装后仍在退出时替换。
    prepareNativeInstall: options.onState ? () => prepareNativeInstall(nativeUpdater) : undefined,
    notify: (options) => dialog.showMessageBox(options),
  });
  /** @type {NodeJS.Timeout[]} */ const timers = [];
  if (!options.repairMode && app.isPackaged && config && process.env.AREAL_GUI_SMOKE !== "1") {
    const check = () => void controller.check(false, { background: true });
    timers.push(setTimeout(check, 8000).unref(), setInterval(check, 10 * 60 * 1000).unref());
  }
  app.once("quit", controller.stopObservingExit);
  app.once("will-quit", () => timers.forEach(clearTimeout));
  return controller;
}
module.exports = { setupUpdater, desktopNetworkSessions };

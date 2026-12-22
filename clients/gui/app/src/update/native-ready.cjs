// @ts-check
"use strict";

const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const { releaseVersion } = require("./config.cjs");
const { nativeText } = require("@areal/workbench/node/native-i18n");

// app.getVersion() 只反映运行中的旧进程，替换期间读不到完整版本时保留未知。
function installedVersion() {
  try {
    const version = execFileSync(
      "/usr/bin/plutil",
      [
        "-extract",
        "CFBundleShortVersionString",
        "raw",
        join(process.resourcesPath, "../Info.plist"),
      ],
      { encoding: "utf8", timeout: 1500, stdio: "pipe" },
    ).trim();
    return releaseVersion(version) ? version : undefined;
  } catch {
    return undefined;
  }
}

// 原生准备可能已经安排退出安装；所有终态释放监听器，失败交由控制器核对。
/** @param {import("electron").AutoUpdater} nativeUpdater @returns {Promise<void>} */
function prepareNativeInstall(nativeUpdater, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      nativeUpdater.removeListener("update-downloaded", ready);
      nativeUpdater.removeListener("error", failed);
      nativeUpdater.removeListener("update-not-available", unavailable);
    };
    const ready = () => {
      cleanup();
      resolve();
    };
    /** @param {unknown} error */
    const failed = (error) => {
      cleanup();
      reject(error);
    };
    const unavailable = () => failed(new Error("原生更新器未确认可安装的更新。"));
    const timer = setTimeout(
      () => failed(new Error(nativeText("update.prepareTimeout"))),
      timeoutMs,
    );
    nativeUpdater.once("update-downloaded", ready);
    nativeUpdater.once("error", failed);
    nativeUpdater.once("update-not-available", unavailable);
    try {
      nativeUpdater.checkForUpdates();
    } catch (error) {
      failed(error);
    }
  });
}

module.exports = { prepareNativeInstall, installedVersion };

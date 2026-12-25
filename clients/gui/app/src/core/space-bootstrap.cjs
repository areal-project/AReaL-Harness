// @ts-check
"use strict";
const { execFileSync } = require("node:child_process");
const { lstatSync } = require("node:fs");
const { join } = require("node:path");
const { resolveCoreBinary } = require("@areal/workbench/node/bundle");

/** 安装版在选择 profile、创建 owner 之前只查旧根。只有疑似旧安装才需要 CLI 核对封存凭证。
 * @param {import("electron").App} app
 * @param {NodeJS.ProcessEnv} [env]
 * @param {typeof resolveCoreBinary} [resolveBinary]
 */
function needsRepair(app, env = process.env, resolveBinary = resolveCoreBinary) {
  if (
    !app.isPackaged ||
    env.AREAL_GUI_USER_DATA ||
    env.AREAL_CORE_HOME ||
    env.AREAL_CORE_USER_HOME ||
    env.AREAL_HARNESS_HOME ||
    env.AREAL_HARNESS_SERVICE_HOME
  )
    return false;
  try {
    const home = env.HOME || app.getPath("home");
    const long = join(
      home,
      process.platform === "darwin"
        ? "Library/Application Support/AReaL Harness Spaces"
        : ".local/share/areal-spaces",
    );
    if (
      !lstatSync(long, { throwIfNoEntry: false }) &&
      !lstatSync(join(home, ".areal", "spaces"), { throwIfNoEntry: false })
    )
      return false;
    const binary = resolveBinary({
      explicit: env.AREAL_CORE_BIN,
      packaged: true,
      resourcesPath: process.resourcesPath,
    });
    const result = execFileSync(binary, ["host", "converge-spaces"], {
      env: { ...env, HOME: home },
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 4096,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(result)?.status !== "ready";
  } catch {
    return true;
  }
}
module.exports = { needsRepair, resolveCoreBinary };

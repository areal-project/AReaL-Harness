import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../app/package.json", import.meta.url))(
  "playwright-core",
);

export const DIRTY_ENV_IGNORE_DEFAULT_ARGS = Object.freeze(["--hide-scrollbars"]);

export function resolveTestBrowserExecutable(
  env = process.env,
  platform = process.platform,
  exists = existsSync,
) {
  const explicit = env.AREAL_GUI_TEST_BROWSER || env.AREAL_CHROMIUM || env.AREAL_CHROMIUM_BIN;
  if (explicit) return { executablePath: explicit };
  if (platform === "linux" && exists("/usr/bin/google-chrome"))
    return { executablePath: "/usr/bin/google-chrome" };
  return { channel: "chrome" };
}

export function buildChromiumLaunchOptions({
  preserveScrollbars = true,
  ignoreDefaultArgs = [],
  args = [],
  ...options
} = {}) {
  let ignore = ignoreDefaultArgs;
  if (ignore === false && preserveScrollbars) ignore = [];
  if (Array.isArray(ignore)) {
    const argsToIgnore = new Set(ignore);
    if (preserveScrollbars) for (const arg of DIRTY_ENV_IGNORE_DEFAULT_ARGS) argsToIgnore.add(arg);
    ignore = [...argsToIgnore];
  }
  const flags =
    process.getuid?.() === 0 && !args.includes("--no-sandbox") ? ["--no-sandbox", ...args] : args;
  return {
    headless: true,
    ...options,
    ...(!options.channel && !options.executablePath ? resolveTestBrowserExecutable() : {}),
    ...((typeof ignore === "boolean" || ignore.length) && { ignoreDefaultArgs: ignore }),
    ...(flags.length && { args: flags }),
  };
}

export const launchTestChromium = (options) => chromium.launch(buildChromiumLaunchOptions(options));
export const launchTestChromiumServer = (options) =>
  chromium.launchServer(buildChromiumLaunchOptions(options));
export const launchTestChromiumPersistent = (userDataDir, options) =>
  chromium.launchPersistentContext(userDataDir, buildChromiumLaunchOptions(options));

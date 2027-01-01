import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { signLocalMacOSApp } from "../../../../scripts/macos-signing-paths.mjs";

const read = createRequire(new URL("../../app/package.json", import.meta.url));

/**
 * Prepare an isolated scratch/active.app copy for update-smoke.
 * Release candidates (indicated by Contents/Resources/app-update.yml or AREAL_GUI_RELEASE=1)
 * must already ship Contents/Resources/areal-update.json and fail closed if it is missing.
 * Only confirmed local non-release ad-hoc copies may receive an isolated smoke config.
 */
export async function prepareIsolatedActiveAppCopy(
  copy,
  {
    env = process.env,
    feedUrl,
    inspectSignature = (bundlePath) =>
      spawnSync("/usr/bin/codesign", ["-dv", "--verbose=4", bundlePath], {
        encoding: "utf8",
      }),
    clearQuarantine = (bundlePath) =>
      spawnSync("/usr/bin/xattr", ["-dr", "com.apple.quarantine", bundlePath], {
        stdio: "ignore",
      }),
    verifySignature = (bundlePath) =>
      spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundlePath], {
        stdio: "pipe",
      }),
    signApp = (bundlePath) =>
      signLocalMacOSApp(bundlePath, (command, args) =>
        execFileSync(command, args, { stdio: "pipe" }),
      ),
  } = {},
) {
  const sigInspect = inspectSignature(copy);
  if (sigInspect.status !== 0) {
    throw new Error(
      `codesign inspection failed for isolated active.app copy: ${(sigInspect.stderr || sigInspect.stdout || "").trim()}`,
    );
  }
  const signatureInfo = `${sigInspect.stdout ?? ""}\n${sigInspect.stderr ?? ""}`;
  const isAdhoc = signatureInfo.includes("Signature=adhoc");
  const resourcesDir = join(copy, "Contents/Resources");
  const updateConfigPath = join(resourcesDir, "areal-update.json");
  const hasAppUpdateYml = existsSync(join(resourcesDir, "app-update.yml"));
  const hasArealUpdateJson = existsSync(updateConfigPath);
  const isReleaseEnv = env.AREAL_GUI_RELEASE === "1";

  if (!hasArealUpdateJson && (hasAppUpdateYml || isReleaseEnv)) {
    throw new Error(
      `Release bundle is missing Contents/Resources/areal-update.json (app-update.yml=${hasAppUpdateYml}, AREAL_GUI_RELEASE=${isReleaseEnv ? "1" : "unset"})`,
    );
  }

  if (!isAdhoc) {
    return { isAdhoc: false, injectedConfig: false, resigned: false };
  }

  clearQuarantine(copy);
  let injectedConfig = false;
  if (isAdhoc && !hasArealUpdateJson && !hasAppUpdateYml && !isReleaseEnv) {
    const resolvedFeedUrl = feedUrl ?? read("./src/update/config.cjs").githubFeedUrl;
    await writeFile(
      updateConfigPath,
      JSON.stringify({ engine: "electron", feedUrl: resolvedFeedUrl }) + "\n",
    );
    injectedConfig = true;
  }

  const verified = !injectedConfig && verifySignature(copy).status === 0;
  let resigned = false;
  if (!verified) {
    await signApp(copy);
    resigned = true;
  }
  return { isAdhoc: true, injectedConfig, resigned };
}

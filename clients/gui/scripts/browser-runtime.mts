import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  keyId,
  localRuntime,
  releasePublicKey,
  stageRuntimeApp,
} from "../../../scripts/browser-runtime.mts";
export * from "../../../scripts/browser-runtime.mts";

const gui = resolve(import.meta.dirname, "..");
const root = resolve(gui, "../..");

if (import.meta.main) {
  const { values } = parseArgs({
    options: { output: { type: "string" }, notarized: { type: "boolean" } },
  });
  assert.ok(values.output, "Specify --output NEW_DIRECTORY");
  const output = resolve(values.output);
  if (values.notarized) {
    assert.equal(
      execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim(),
      "",
      "Runtime release requires clean checkout",
    );
    assert.ok(
      process.env.AREAL_BROWSER_PRIVATE_KEY_FILE &&
        process.env.CSC_NAME &&
        process.env.APPLE_KEYCHAIN_PROFILE,
      "Missing runtime release credentials",
    );
    assert.equal(
      keyId(
        createPublicKey(createPrivateKey(readFileSync(process.env.AREAL_BROWSER_PRIVATE_KEY_FILE))),
      ),
      keyId(releasePublicKey()),
    );
  }
  execFileSync("pnpm", ["--dir", gui, "--filter", "@areal/browser-automation", "run", "build"], {
    stdio: "inherit",
  });
  if (!values.notarized) console.log(JSON.stringify(await localRuntime(output, "release-local")));
  else {
    const app = await stageRuntimeApp(output + ".stage", "release");
    const result = spawnSync(
      process.execPath,
      [join(gui, "scripts/notarize-macos.mjs"), "--runtime", "--app", app, "--output", output],
      { stdio: "inherit" },
    );
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}

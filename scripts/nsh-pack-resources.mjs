import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createPublicKey } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalBytes,
  descriptorName,
  loadBrowserRuntimePinConfig,
  stageBrowser,
  verifyBrowserPins,
  verifyDescriptor,
} from "./browser-runtime.mts";
import { bundledInputHashes, cloneTree, sha, withTargetProfileLock } from "./nsh-local-cache.mjs";
import { signCore, signBrowser } from "./package-nsh-local.mjs";

const root = resolve(import.meta.dirname, "..");
export const CORE_PROFILE = "release-local";
const cfg = loadBrowserRuntimePinConfig();
const fileSha = (file) => sha(fs.readFileSync(file));

export function defaultCoreTargetDir(env = process.env, homeDir = homedir()) {
  const cargoHome = env.CARGO_HOME?.trim() || join(homeDir, ".cargo");
  return resolve(join(cargoHome, "targets"));
}

function sharedTargetDir(env) {
  return resolve(root, env.CARGO_TARGET_DIR?.trim() || defaultCoreTargetDir(env));
}

function cargoPath(env) {
  // Both local-cargo.py and stageBrowser use PATH. The huacnlee fork ignores
  // both directory overrides, but standalone stock Cargo needs no rustup.
  const options = {
    cwd: root,
    env: { ...env, PATH: env.PATH || process.env.PATH },
    encoding: "utf8",
  };
  function stock(command) {
    const { status, stdout } = spawnSync(command, ["--version"], options);
    return status === 0 && /^cargo \d/.test(stdout) && !stdout.includes("huacnlee");
  }
  if (stock("cargo")) return options.env.PATH;
  const cargo = execFileSync("rustup", ["which", "cargo"], options).trim();
  assert(stock(cargo), "stock Cargo required for isolated packaging");
  return env.PATH ? dirname(cargo) + delimiter + env.PATH : dirname(cargo);
}

export function coreBuildEnv(env, targetDir) {
  return {
    ...env,
    PATH: cargoPath(env),
    // Cargo checks relative dep-info by mtime. Keep fingerprints local to this
    // checkout and leave cross-worktree reuse to local-cargo.py's sccache.
    CARGO_BUILD_BUILD_DIR: resolve(root, env.CARGO_BUILD_BUILD_DIR?.trim() || "target"),
    CARGO_TARGET_DIR: targetDir,
    CARGO_PROFILE_RELEASE_LOCAL_STRIP: env.CARGO_PROFILE_RELEASE_LOCAL_STRIP ?? "none",
    CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP:
      env.CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP ?? "none",
  };
}

export function verifyExternal(res) {
  const raw = fs.readFileSync(join(res, descriptorName));
  assert.equal(sha(raw), cfg.descriptorSha256, "external descriptor mismatch");
  const descriptor = JSON.parse(raw);
  assert(raw.equals(canonicalBytes(descriptor)), "noncanonical browser descriptor");
  const key = createPublicKey({
    type: "spki",
    format: "der",
    key: Buffer.from(cfg.pin.split(":")[0], "base64"),
  });
  const contract = verifyDescriptor(descriptor, key);
  assert.equal(contract.archive.sha256, cfg.archiveSha256, "archive mismatch");
  const core = join(res, "areal-core");
  const manifest = JSON.parse(fs.readFileSync(join(core, "manifest.json")));
  assert.equal(
    manifest.browserRuntimeDescriptorSha256,
    cfg.descriptorSha256,
    "Host runtime mismatch",
  );
  const binary = fs.readFileSync(join(core, "bin/areal"));
  for (const value of [cfg.pin, cfg.descriptorUrl, cfg.archiveUrl])
    assert(binary.includes(value), "Host missing runtime pin or URL");
  return descriptor.pins;
}

export function bundledInputs(targetDir = defaultCoreTargetDir(), profile = CORE_PROFILE) {
  const automation = join(root, "packages/browser-automation");
  const library = fs.realpathSync(join(automation, "node_modules/playwright-core"));
  const { registry } = createRequire(import.meta.url)(
    join(library, "lib/server/registry/index.js"),
  );
  const paths = {
    runtime: join(targetDir, profile, "areal-browser-worker"),
    node: process.execPath,
    chromium: registry.findExecutable("chromium").executablePath(),
    worker: join(automation, "dist/modeBWorker.cjs"),
    provider: join(automation, "dist/modeBProvider.cjs"),
  };
  return bundledInputHashes(paths, library);
}

export async function buildResources({
  env,
  args,
  stage,
  res,
  materialize,
  options,
  digests,
  keys,
  run,
}) {
  const identity = args["sign-identity"];
  const sharedTarget = sharedTargetDir(env);
  await materialize("areal-core", async (out) => {
    const prebuilt = env.AREAL_PREBUILT_CORE === "1";
    let packageTargetDir = sharedTarget;
    if (!prebuilt) {
      // Ordinary Cargo writers do not take our pack lock.
      packageTargetDir = fs.mkdtempSync(join(fs.realpathSync(stage), "core-target-"));
    } else if (!env.CARGO_TARGET_DIR?.trim()) {
      const localTarget = join(root, "target");
      if (fs.existsSync(join(localTarget, CORE_PROFILE, "areal"))) packageTargetDir = localTarget;
    }
    const coreEnv = prebuilt
      ? { ...env, CARGO_TARGET_DIR: packageTargetDir }
      : coreBuildEnv(env, packageTargetDir);
    await withTargetProfileLock(prebuilt ? packageTargetDir : sharedTarget, CORE_PROFILE, () => {
      if (!prebuilt) {
        run(
          coreEnv,
          "python3",
          "scripts/prepare-runtime-shell.py",
          "--profile",
          CORE_PROFILE,
          "--target-dir",
          packageTargetDir,
        );
        run(
          coreEnv,
          "python3",
          "scripts/local-cargo.py",
          "build",
          "--locked",
          "--profile",
          CORE_PROFILE,
          "-p",
          "areal-cli",
          "-p",
          "areal-runtime",
          "-p",
          "areal-runtime-fs",
          "--timings",
        );
      }
      run(
        coreEnv,
        "python3",
        "scripts/package.py",
        "--profile",
        CORE_PROFILE,
        "--target-dir",
        packageTargetDir,
        "--unsigned-local",
        "--output",
        out,
      );
    });
    if (identity) await signCore(out, identity);
  });
  if (options.coreInputHash) {
    const manifest = JSON.parse(fs.readFileSync(join(res, "areal-core/manifest.json"), "utf8"));
    assert.equal(
      manifest.coreBuild?.inputHash,
      options.coreInputHash,
      "Core manifest inputHash mismatch",
    );
  }
  if (args["skip-browser"]) return;
  if (!options.bundled) {
    const reference = join(stage, "reference");
    await materialize(
      "areal-browser",
      (out) => {
        fs.mkdirSync(out);
        const file = join(out, descriptorName);
        if (env.AREAL_BROWSER_RUNTIME_DIR)
          fs.copyFileSync(join(env.AREAL_BROWSER_RUNTIME_DIR, descriptorName), file);
        else
          run(
            env,
            "/usr/bin/curl",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
            "-fsSL",
            "--max-filesize",
            "8388608",
            "--max-time",
            "60",
            cfg.descriptorUrl,
            "-o",
            file,
          );
        assert.equal(fileSha(file), cfg.descriptorSha256, "unexpected browser runtime descriptor");
      },
      reference,
    );
    fs.renameSync(join(reference, descriptorName), join(res, descriptorName));
    verifyExternal(res);
    return;
  }
  function refreshPins() {
    options.browser = bundledInputs(sharedTarget, CORE_PROFILE);
    digests["areal-browser"] = keys()["areal-browser"];
  }
  refreshPins();
  await materialize("areal-browser", async (out) => {
    run(env, "npm", "--prefix", "packages/browser-automation", "run", "build");
    const browser = join(stage, "areal-browser");
    await withTargetProfileLock(sharedTarget, CORE_PROFILE, async () => {
      // Keep the worker at the stable location that bundledInputs hashes across packs.
      run(
        coreBuildEnv(env, sharedTarget),
        "python3",
        "scripts/local-cargo.py",
        "--lock-exec",
        "--",
        process.execPath,
        fileURLToPath(import.meta.url),
        "--stage",
        stage,
      );
      const initial = await verifyBrowserPins(browser);
      refreshPins();
      for (const [name, pin] of Object.entries(initial))
        assert.equal(pin.sha256, options.browser[name], "browser input changed: " + name);
    });
    if (identity) await signBrowser(browser, identity);
    await verifyBrowserPins(browser);
    cloneTree(browser, out);
  });
  await verifyBrowserPins(join(res, "areal-browser"));
}

if (import.meta.main) {
  if (process.argv[2] === "--stage") await stageBrowser(process.argv[3], CORE_PROFILE);
  else verifyExternal(process.argv[2]);
}

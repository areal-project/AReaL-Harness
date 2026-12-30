import assert from "node:assert/strict";
import { createPublicKey } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalBytes,
  descriptorName,
  loadBrowserRuntimePinConfig,
  stageBrowser,
  verifyBrowserPins,
  verifyDescriptor,
} from "../clients/gui/scripts/browser-runtime.mts";
import { cloneTree, sha } from "./nsh-local-cache.mjs";
import { signCore, signBrowser } from "./package-nsh-local.mjs";

const root = resolve(import.meta.dirname, "..");
const cfg = loadBrowserRuntimePinConfig();
const fileSha = (file) => sha(fs.readFileSync(file));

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

function bundledInputs() {
  const automation = join(root, "packages/browser-automation");
  const library = fs.realpathSync(join(automation, "node_modules/playwright-core"));
  const { registry } = createRequire(import.meta.url)(
    join(library, "lib/server/registry/index.js"),
  );
  const paths = {
    runtime: join(root, "target/release/areal-browser-worker"),
    node: process.execPath,
    chromium: registry.findExecutable("chromium").executablePath(),
    worker: join(automation, "dist/modeBWorker.cjs"),
    provider: join(automation, "dist/modeBProvider.cjs"),
  };
  return Object.fromEntries(
    Object.entries(paths).map(([key, path]) => [key, fs.existsSync(path) ? fileSha(path) : null]),
  );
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
  await materialize("areal-core", async (out) => {
    if (env.AREAL_PREBUILT_CORE !== "1") run(env, "make", "release");
    run(
      env,
      "python3",
      "scripts/package.py",
      "--profile",
      "release",
      "--unsigned-local",
      "--output",
      out,
    );
    if (identity) await signCore(out, identity);
  });
  await materialize("areal-gui", (out) => {
    run(env, "pnpm", "--dir", "clients/gui", "build");
    cloneTree(join(root, "clients/gui/renderer/dist"), out);
    fs.rmSync(join(out, "bundle-analysis.json"), { force: true });
  });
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
    options.browser = bundledInputs();
    digests["areal-browser"] = keys()["areal-browser"];
  }
  refreshPins();
  await materialize("areal-browser", async (out) => {
    run(
      env,
      "pnpm",
      "--dir",
      "clients/gui",
      "--filter",
      "@areal/browser-automation",
      "run",
      "build",
    );
    // stageBrowser invokes Cargo; pass it exactly the same profile and flags as Core.
    run(
      env,
      "python3",
      "scripts/local-cargo.py",
      "--lock-exec",
      "--",
      process.execPath,
      fileURLToPath(import.meta.url),
      "--stage",
      stage,
    );
    const browser = join(stage, "areal-browser");
    const initial = await verifyBrowserPins(browser);
    refreshPins();
    for (const [name, pin] of Object.entries(initial))
      assert.equal(pin.sha256, options.browser[name], "browser input changed: " + name);
    if (identity) await signBrowser(browser, identity);
    await verifyBrowserPins(browser);
    cloneTree(browser, out);
  });
  await verifyBrowserPins(join(res, "areal-browser"));
}

if (import.meta.main) {
  if (process.argv[2] === "--stage") await stageBrowser(process.argv[3], "release");
  else verifyExternal(process.argv[2]);
}

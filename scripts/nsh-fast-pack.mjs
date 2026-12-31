import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  cloneTree,
  layerKeys,
  sha,
  stageLongbridge,
  useLayer,
  withLock,
} from "./nsh-local-cache.mjs";

const root = resolve(import.meta.dirname, "..");
const nsh = "clients/nsh/scripts/nsh.sh";
export const CORE_PROFILE = "release-local";
const text = (cmd, args, cwd = root) =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 32 << 20 }).trimEnd();
const head = () => text("git", ["rev-parse", "HEAD"]);
const read = (file) => JSON.parse(fs.readFileSync(file));
const remove = (path) => fs.rmSync(path, { recursive: true, force: true });
const run = (env, cmd, ...args) => execFileSync(cmd, args, { env, cwd: root, stdio: "inherit" });
const ms = (start) => Math.round(performance.now() - start);

function prepareHome(env) {
  // --stage-home only accepts a new private directory outside the checkout.
  const fresh = fs.mkdtempSync(join(tmpdir(), "nsh-longbridge-"));
  try {
    prepareLongbridge(env, fresh);
  } finally {
    remove(fresh);
  }
}

function prepareLongbridge(env, fresh) {
  // Let NSH retarget the upstream requirement itself. Otherwise it skips app-crates
  // generation.
  run({ ...env, NSH_HOME: fresh }, nsh, "prepare-longbridge", "--stage-home");
  const entry = read(join(root, "clients/nsh/nsh.lock")).packages.find(
    (p) => p.name === "nsh-longbridge",
  );
  assert(
    !entry.dir.split("/").includes("..") &&
      entry.dir.startsWith("github.com/longbridge/nsh-longbridge/"),
  );
  const src = join(fresh, "nshms", entry.dir),
    dest = join(env.NSH_HOME, "nshms", entry.dir);
  const file = join(src, "Cargo.toml");
  fs.writeFileSync(
    file,
    fs.readFileSync(file, "utf8").replaceAll('version = "=0.12.0"', 'version = "0.10"'),
  );
  fs.mkdirSync(dirname(dest), { recursive: true });
  assert(
    fs.realpathSync(dirname(dest)).startsWith(fs.realpathSync(env.NSH_HOME) + "/"),
    "unsafe NSH module path",
  );
  stageLongbridge(src, dest);
}

async function shellLayer(dir, digest, noCache, env, stage, name, validate) {
  prepareHome(env);
  const raw = join(stage, "raw");
  const pack = (native, reuse) =>
    run(
      { ...env, AREAL_NSH_PACK_NATIVE: native, ...(reuse ? { CARGO_TARGET_DIR: native } : {}) },
      ...(reuse ? [] : ["python3", "scripts/local-cargo.py", "--lock-exec", "--"]),
      nsh,
      "package",
      "--target",
      "macos",
      "-o",
      raw,
      ".",
    );
  const build = (out) => {
    fs.mkdirSync(out);
    pack(join(out, "native"), false);
    cloneTree(join(raw, name), join(out, "raw.app"));
    assert(
      !fs
        .readFileSync(join(out, "raw.app/Contents/Info.plist"), "utf8")
        .includes("<key>LSEnvironment</key>"),
      "cached raw.app must not contain LSEnvironment",
    );
    fs.rmSync(join(out, "raw.app/Contents/Resources/nsh"), { recursive: true });
    validate();
  };
  let layer = await useLayer(dir, digest, noCache, build);
  const shell = join(stage, "shell");
  let copy = cloneTree(layer.path, shell);
  if (layer.status === "HIT") {
    const native = join(shell, "native");
    try {
      pack(native, true);
    } catch (error) {
      if (!fs.existsSync(join(native, "changed"))) throw error;
      remove(shell);
      remove(raw);
      layer = await useLayer(dir, digest, true, build);
      copy = cloneTree(layer.path, shell);
    }
  }
  const app = join(shell, "raw.app");
  fs.renameSync(join(raw, name, "Contents/Resources/nsh"), join(app, "Contents/Resources/nsh"));
  return { app, status: layer.status, copy };
}

export function applyReleaseLocalStripDefaults(env) {
  env.CARGO_PROFILE_RELEASE_LOCAL_STRIP ??= "none";
  env.CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP ??= "none";
  env.CARGO_PROFILE_RUNNER_LTO ??= "off";
  env.CARGO_PROFILE_RUNNER_CODEGEN_UNITS ??= "16";
  env.CARGO_PROFILE_RUNNER_STRIP ??= "none";
  env.CARGO_PROFILE_RUNNER_BUILD_OVERRIDE_STRIP ??= "none";
  return env;
}

export function packEnvFlags(env) {
  return Object.entries(env)
    .filter(([key]) =>
      /^(CARGO_PROFILE_|CARGO_TARGET_.*_LINKER|RUSTFLAGS|CARGO_ENCODED_RUSTFLAGS|MACOSX_DEPLOYMENT_TARGET|SDKROOT|NSH_HELPER_IDENTITY)/.test(
        key,
      ),
    )
    .sort();
}

export function coreBuildRecipe(env, profile = CORE_PROFILE) {
  return execFileSync(
    "python3",
    [
      "-c",
      'import json,sys; sys.path.insert(0,"scripts"); import verification as v; print(json.dumps(v.build_recipe(v.ROOT,sys.argv[1]),sort_keys=True))',
      profile,
    ],
    { cwd: root, env, encoding: "utf8" },
  ).trim();
}

export function coreSourceInputHash(repoRoot = root, env = process.env) {
  const digest = execFileSync(
    "python3",
    [
      "-c",
      "import sys; sys.path.insert(0, sys.argv[1]); import package; print(package.source_input_hash(sys.argv[2]))",
      join(root, "scripts"),
      repoRoot,
    ],
    { cwd: repoRoot, env, encoding: "utf8" },
  ).trim();
  assert(/^[a-f0-9]{64}$/.test(digest), "unable to verify canonical Core source_input_hash");
  return digest;
}

function inputs(env, args, config) {
  const cli = fs.realpathSync(text("which", ["nsh"]));
  const flags = packEnvFlags(env);
  return {
    arch: process.arch,
    cli: [text("nsh", ["--version"]), sha(fs.readFileSync(cli))],
    rust: coreBuildRecipe(env, CORE_PROFILE),
    coreInputHash: coreSourceInputHash(root, env),
    nativeRust: text("rustc", ["--version"], join(root, "clients/nsh")),
    icon: join("clients/nsh", config.icon.macos),
    flags,
    identity: args["sign-identity"],
    host: env.AREAL_BROWSER_RUNTIME_PIN,
    bundled: !!args["bundle-browser"],
  };
}

export async function fastPack(args, finish) {
  const start = performance.now();
  assert.equal(process.platform, "darwin");
  const cache = resolve(
    args["cache-dir"] ||
      process.env.AREAL_NSH_CACHE_DIR ||
      join(homedir(), "Library/Caches/areal-harness/nsh-local-pack"),
  );
  const config = read(join(root, "clients/nsh/nsh.json"));
  const name = config.name + ".app";
  assert(!name.includes("/"), "unexpected NSH application name");
  const dest = args.output
    ? resolve(args.output)
    : resolve(args["out-dir"] || "target/nsh-local", name);
  assert(
    dest.endsWith(".app") && !fs.lstatSync(dest, { throwIfNoEntry: false }),
    "expected new .app output",
  );
  args.revision ??= head();
  assert.equal(args.revision, head(), "revision mismatch");
  args["sign-identity"] ??= process.env.NSH_HELPER_IDENTITY;
  const lsEnv = Object.create(null);
  for (const pair of args["ls-env"] ?? []) {
    const index = pair.indexOf("=");
    assert(
      index > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(pair.slice(0, index)),
      "expected --ls-env KEY=VAL",
    );
    lsEnv[pair.slice(0, index)] = pair.slice(index + 1);
  }
  if (args["swarm-v1"]) lsEnv.AREAL_SWARM_V1 = "1";
  const env = applyReleaseLocalStripDefaults({ ...process.env, NSH_HOME: join(cache, "nsh-home") });
  if (!args["skip-browser"])
    for (const line of text("python3", ["scripts/package.py", "--browser-runtime-env"]).split(
      "\n",
    )) {
      const i = line.indexOf("=");
      env[line.slice(0, i)] = line.slice(i + 1);
    }
  fs.mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  return withLock(cache, async () => {
    for (const dir of [env.NSH_HOME, join(cache, "layers")]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      assert(fs.lstatSync(dir).isDirectory(), "unsafe cache path");
    }
    const stage = fs.mkdtempSync(join(dirname(dest), ".nsh-"));
    try {
      const options = inputs(env, args, config);
      const keys = () =>
        layerKeys(
          root,
          text("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
            .split("\0")
            .filter(Boolean),
          { ...options, coreInputHash: coreSourceInputHash(root, env) },
        );
      const digests = keys();
      const rows = [];
      const layerDir = (name) => join(cache, "layers", name);
      const timer = (layer, result, since) =>
        rows.push({ layer, status: result.status, copy: result.copy, elapsedMs: ms(since) });
      const t = performance.now();
      const shell = await shellLayer(
        layerDir("nsh-shell"),
        digests["nsh-shell"],
        args["no-cache"],
        env,
        stage,
        name,
        () => assert.equal(keys()["nsh-shell"], digests["nsh-shell"], "native inputs changed"),
      );
      timer("nsh-shell", shell, t);
      const app = shell.app;
      const res = join(app, "Contents/Resources");
      const materialize = async (layer, build, destination = join(res, layer)) => {
        const since = performance.now();
        const result = await useLayer(
          layerDir(layer),
          digests[layer],
          args["no-cache"],
          build,
          () => {
            assert.equal(head(), args.revision, "checkout changed");
            assert.equal(keys()[layer], digests[layer], "layer inputs changed: " + layer);
            return digests[layer];
          },
        );
        result.copy = cloneTree(result.path, destination);
        timer(layer, result, since);
      };
      const { buildResources } = await import("./nsh-pack-resources.mjs");
      await buildResources({ env, args, stage, res, materialize, options, digests, keys, run });
      assert.equal(head(), args.revision, "checkout changed");
      const currentCoreInputHash = coreSourceInputHash(root, env);
      assert.equal(currentCoreInputHash, options.coreInputHash, "Core source inputs changed");
      assert.deepEqual(keys(), digests, "packaging inputs changed");
      const seal = performance.now();
      await finish(app, args, lsEnv, currentCoreInputHash);
      fs.renameSync(app, dest);
      console.table(rows);
      console.log(JSON.stringify({ layers: rows, signVerifyMs: ms(seal), elapsedMs: ms(start) }));
      return dest;
    } finally {
      remove(stage);
    }
  });
}

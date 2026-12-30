import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cloneTree, layerKeys, sha, snapshot, useLayer, withLock } from "./nsh-local-cache.mjs";

const root = resolve(import.meta.dirname, "..");
const nsh = "clients/nsh/scripts/nsh.sh";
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
    stageLongbridge(env, fresh);
  } finally {
    remove(fresh);
  }
}

function stageLongbridge(env, fresh) {
  // Let NSH retarget the upstream requirement itself. Otherwise it skips app-crates
  // generation and the two paths to areal-mode-a collide in Cargo.lock.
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
    fs.readFileSync(file, "utf8").replaceAll('version = "=0.11.1"', 'version = "0.10"'),
  );
  fs.mkdirSync(dirname(dest), { recursive: true });
  assert(
    fs.realpathSync(dirname(dest)).startsWith(fs.realpathSync(env.NSH_HOME) + "/"),
    "unsafe NSH module path",
  );
  if (fs.existsSync(dest) && JSON.stringify(snapshot(src)) === JSON.stringify(snapshot(dest)))
    return;
  remove(dest);
  fs.cpSync(src, dest, { recursive: true });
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

function inputs(env, args, config, lsEnv) {
  const cli = fs.realpathSync(text("which", ["nsh"]));
  const flags = Object.entries(env)
    .filter(([key]) =>
      /^(CARGO_PROFILE_|CARGO_TARGET_.*_LINKER|RUSTFLAGS|CARGO_ENCODED_RUSTFLAGS|MACOSX_DEPLOYMENT_TARGET|SDKROOT|NSH_HELPER_IDENTITY)/.test(
        key,
      ),
    )
    .sort();
  return {
    arch: process.arch,
    node: process.version,
    cli: [text("nsh", ["--version"]), sha(fs.readFileSync(cli))],
    rust: execFileSync(
      "python3",
      [
        "-c",
        'import json,sys; sys.path.insert(0,"scripts"); import verification as v; print(json.dumps(v.build_recipe(v.ROOT,"release"),sort_keys=True))',
      ],
      { cwd: root, env, encoding: "utf8" },
    ).trim(),
    nativeRust: text("rustc", ["--version"], join(root, "clients/nsh")),
    icon: join("clients/nsh", config.icon.macos),
    flags,
    identity: args["sign-identity"],
    revision: args.revision,
    host: env.AREAL_BROWSER_RUNTIME_PIN,
    lsEnv,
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
  const env = { ...process.env, NSH_HOME: join(cache, "nsh-home") };
  env.CARGO_PROFILE_RELEASE_STRIP ??= "none";
  env.CARGO_PROFILE_RELEASE_BUILD_OVERRIDE_STRIP ??= "none";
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
      const options = inputs(env, args, config, lsEnv);
      const keys = () =>
        layerKeys(
          root,
          text("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
            .split("\0")
            .filter(Boolean),
          options,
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
      assert.deepEqual(keys(), digests, "packaging inputs changed");
      const seal = performance.now();
      await finish(app, args, lsEnv);
      fs.renameSync(app, dest);
      console.table(rows);
      console.log(JSON.stringify({ layers: rows, signVerifyMs: ms(seal), elapsedMs: ms(start) }));
      return dest;
    } finally {
      remove(stage);
    }
  });
}

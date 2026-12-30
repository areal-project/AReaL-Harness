import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hash = (obj) => sha(JSON.stringify(obj));
const exists = (path) => fs.lstatSync(path, { throwIfNoEntry: false });
const remove = (path) => fs.rmSync(path, { recursive: true, force: true });

export function bundledInputHashes(paths, library) {
  const pins = {};
  for (const [name, path] of Object.entries(paths))
    pins[name] = fs.existsSync(path) ? sha(fs.readFileSync(path)) : null;
  // The worker imports this tree at runtime. It can drift independently of the five pins.
  return { ...pins, playwrightCore: hash(snapshot(library)) };
}

export function layerKeys(root, paths, inputs) {
  const shell = [],
    core = [],
    gui = [],
    browser = [];
  for (const path of paths.toSorted()) {
    const targets = [];
    const under = (...prefixes) => prefixes.some((prefix) => path.startsWith(prefix + "/"));
    const common =
      ["Cargo.lock", "Cargo.toml", "rust-toolchain.toml"].includes(path) ||
      under(".cargo", "clients/client-core", "clients/client-transport");
    if (
      common ||
      under(
        "core/protocol",
        "core/host-protocol",
        "upstream",
        "clients/nsh/ext",
        "clients/nsh/patches",
        "clients/nsh/scripts",
      ) ||
      ([
        "rust-toolchain.toml",
        "package.json",
        "package-lock.json",
        "nsh.json",
        "nsh.lock",
      ].includes(path.slice("clients/nsh/".length)) &&
        path.startsWith("clients/nsh/")) ||
      path === "scripts/nsh-pack-cargo.py" ||
      path === inputs.icon
    )
      targets.push(shell);
    if (
      common ||
      under(
        "core",
        "runtime",
        "schemas",
        "upstream/schemas",
        "clients/cli",
        "clients/tui",
        "clients/gui/packages/workbench/assets",
        "skills/native-swarm",
      ) ||
      [
        "LICENSE",
        "Makefile",
        "scripts/package.py",
        "scripts/prepare-runtime-shell.py",
        "scripts/local-cargo.py",
        "scripts/verification.py",
        "scripts/install.py",
        "scripts/core-cache.py",
      ].includes(path)
    )
      targets.push(core);
    if (
      (under("clients/gui", "clients/client-ts", "packages/ui-tokens", "schemas") ||
        path === "pnpm-lock.yaml") &&
      !path
        .split("/")
        .some((name) =>
          ["node_modules", "dist", "coverage", "test-results", "playwright-report"].includes(name),
        )
    )
      targets.push(gui);
    if (
      [
        "schemas/areal-browser-runtime-v1.json",
        "schemas/browser-runtime-pin.json",
        "clients/gui/scripts/browser-runtime.mts",
      ].includes(path)
    )
      targets.push(browser);
    if (path === "clients/gui/scripts/macos-signing-paths.mjs") targets.push(core, browser);
    if (
      inputs.bundled &&
      (under(
        "packages/browser-automation",
        "runtime/exec-native",
        "runtime/host-tools",
        "runtime/protocol",
        "runtime/supervisor",
        ".cargo",
        "clients/gui/patches",
      ) ||
        [
          "clients/gui/scripts/browser-jit.plist",
          "Cargo.lock",
          "Cargo.toml",
          "rust-toolchain.toml",
          "clients/gui/pnpm-lock.yaml",
          "clients/gui/pnpm-workspace.yaml",
        ].includes(path))
    )
      targets.push(browser);
    if (!targets.length) continue;
    const file = join(root, path),
      stat = exists(file);
    if (!stat) continue;
    assert(stat.isFile(), "unexpected input: " + path);
    const row = [path, stat.mode, sha(fs.readFileSync(file))];
    for (const target of targets) target.push(row);
  }
  const {
    arch,
    cli,
    rust,
    nativeRust,
    flags,
    identity,
    lsEnv,
    browser: pins,
    revision,
    host,
    node,
  } = inputs;
  return {
    "nsh-shell": hash([shell, arch, cli, nativeRust, flags, lsEnv]),
    "areal-core": hash([core, arch, rust, flags, identity, revision, host]),
    "areal-gui": hash([gui, node]),
    "areal-browser": hash([browser, pins, inputs.bundled && [identity, arch, rust, flags]]),
  };
}

// flock belongs to the open file description. Keep the descriptor (and lock inode) alive
// for the whole build, including final verification and eviction. A crash releases it.
export async function withLock(root, fn) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  assert(fs.lstatSync(root).isDirectory(), "unsafe cache directory");
  const fd = fs.openSync(
    join(root, ".pack.lock"),
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      execFileSync(
        "python3",
        ["-c", "import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)"],
        { stdio: ["ignore", "ignore", "pipe", fd] },
      );
    } catch (err) {
      if (String(err.stderr).includes("BlockingIOError")) throw Error("NSH cache locked: " + root);
      throw err;
    }
    return await fn();
  } finally {
    fs.closeSync(fd);
  }
}

export function cloneTree(src, dest, run = execFileSync) {
  assert(!exists(dest), "destination exists: " + dest);
  try {
    run("/bin/cp", ["-cR", src, dest], { stdio: "pipe" });
    return "cp -cR";
  } catch {
    remove(dest);
    fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
    return "copy";
  }
}

// Include empty directories, executable bits and link names. Never follow a cached link.
export function snapshot(root) {
  const rows = [];
  function visit(rel) {
    const path = join(root, rel),
      stat = fs.lstatSync(path);
    if (stat.isDirectory()) {
      rows.push([rel, stat.mode]);
      for (const name of fs.readdirSync(path).sort()) visit(join(rel, name));
    } else if (rel && stat.isSymbolicLink()) {
      const target = fs.readlinkSync(path);
      assert(!isAbsolute(target) && !target.split("/").includes(".."), "unsafe link");
      rows.push([rel, "link", target]);
    } else {
      assert(rel && stat.isFile(), "unsafe layer file: " + path);
      rows.push([rel, stat.mode, sha(fs.readFileSync(path))]);
    }
  }
  visit("");
  assert(rows.length > 1, "empty layer");
  return rows;
}

// All callers hold the cache lock, so temporary directories can only be abandoned.
function cleanInterrupted(dir) {
  for (const name of fs.readdirSync(dir)) {
    if (/^\.(building|trash)-[A-Za-z0-9]{6}$/.test(name)) remove(join(dir, name));
  }
}

function discard(old) {
  const trash = fs.mkdtempSync(join(dirname(old), ".trash-"));
  fs.renameSync(old, join(trash, "old"));
  remove(trash);
}

export function stageLongbridge(src, dest, run = execFileSync) {
  const dir = dirname(dest);
  cleanInterrupted(dir);
  const expected = hash(snapshot(src));
  if (exists(dest)?.isDirectory()) {
    try {
      if (hash(snapshot(dest)) === expected) return;
    } catch {
      // An interrupted or unsafe cached module is a miss.
    }
  }
  const stage = fs.mkdtempSync(join(dir, ".building-"));
  try {
    const output = join(stage, "payload");
    // Preserve modes even when the source was prepared under a different umask.
    run("/bin/cp", ["-pR", src, output]);
    assert.equal(hash(snapshot(output)), expected, "Longbridge staging mismatch");
    if (exists(dest)) discard(dest);
    fs.renameSync(output, dest);
  } finally {
    remove(stage);
  }
}

export async function useLayer(dir, digest, noCache, build, finalDigest = () => digest) {
  assert(/^[a-f0-9]{64}$/.test(digest));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assert(fs.lstatSync(dir).isDirectory());
  cleanInterrupted(dir);
  let entry = join(dir, digest);
  const ready = join(entry, ".ready.json");
  let hit = false;
  if (!noCache && exists(entry)?.isDirectory() && exists(ready)?.isFile()) {
    try {
      const data = JSON.parse(fs.readFileSync(ready, "utf8"));
      hit =
        data.digest === digest &&
        JSON.stringify(data.files) === JSON.stringify(snapshot(join(entry, "payload")));
    } catch {
      /* A malformed or incomplete generation is a cache miss. */
    }
  }
  if (!hit) {
    const stage = fs.mkdtempSync(join(dir, ".building-"));
    try {
      const output = join(stage, "payload");
      await build(output);
      // Staging can refresh the browser worker. Publish under the actual five inputs.
      digest = finalDigest();
      assert(/^[a-f0-9]{64}$/.test(digest));
      entry = join(dir, digest);
      const files = snapshot(output);
      fs.writeFileSync(join(stage, ".ready.json"), JSON.stringify({ digest, files }));
      if (exists(entry)) discard(entry);
      fs.renameSync(stage, entry);
    } finally {
      remove(stage);
    }
  }
  const others = fs
    .readdirSync(dir)
    .filter((name) => name !== digest && /^[a-f0-9]{64}$/.test(name))
    .map((name) => join(dir, name))
    .sort((a, b) => fs.lstatSync(b).mtimeMs - fs.lstatSync(a).mtimeMs);
  for (const old of others.slice(1)) discard(old);
  const previous = others.length ? fs.lstatSync(others[0]).mtimeMs : 0;
  const now = Math.max(Date.now(), previous + 1) / 1000;
  fs.utimesSync(entry, now, now);
  return { path: join(entry, "payload"), status: hit ? "HIT" : "MISS" };
}

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  bundledInputHashes,
  layerKeys,
  useLayer,
  cloneTree,
  stageLongbridge,
  withLock,
} from "../nsh-local-cache.mjs";

const root = resolve(import.meta.dirname, "../..");
const script = "scripts/package-nsh-local.mjs";
const executable = "AReaLHarnessNSH",
  revision = "a".repeat(40);
const resources = "Contents/Resources",
  plist = "Contents/Info.plist";
const sha = (path) => createHash("sha256").update(fs.readFileSync(path)).digest("hex");

function fixture(t) {
  const cwd = fs.mkdtempSync(join(tmpdir(), "package nsh "));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const raw = "Experimental App.app",
    app = join(cwd, "out", raw);
  const put = (file, data = "abc") => {
    const path = join(cwd, file);
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, data, { mode: 0o755 });
    return path;
  };
  put(
    join(raw, plist),
    `<?xml version="1.0"?><plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>org.areal.fixture</string>
    <key>CFBundleExecutable</key><string>${executable}Experimental</string></dict></plist>`,
  );
  put(join(raw, "Contents/MacOS", executable + "Experimental"));
  put(join(raw, resources, "nsh/app.json"), "{}");
  put(join(raw, resources, "nsh/bundle.nshc"));
  put("core/bin/areal");
  put("core/manifest.json", JSON.stringify({ sourceRevision: revision }));
  const run = (error, ...args) => {
    const result = spawnSync(process.execPath, [join(root, script), ...args], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(result.status, error ? 1 : 0, result.stderr);
    if (error) assert.match(JSON.parse(result.stderr).error, error);
  };
  const inputs = ["--nsh-app", raw, "--core-dir", "core"];
  const output = ["--revision", revision, "--out-dir", "out"];
  const assemble = (error, ...args) =>
    run(error, "assemble", ...inputs, ...output, ...(args.length ? args : ["--skip-browser"]));
  return {
    cwd,
    raw,
    app,
    put,
    run,
    assemble,
    verify: (error) => run(error, "--verify", "--app", app),
  };
}

test("assembly rejects stale renderer assets carried in by the raw app", (t) => {
  const { raw, put, assemble } = fixture(t);
  put(join(raw, resources, "areal-gui/index.html"));
  assemble(/unexpected GUI resources/);
});

test("NSH packaging and its shared helpers stay independent of GUI sources", () => {
  for (const file of [
    "package-nsh-local.mjs",
    "nsh-fast-pack.mjs",
    "nsh-local-cache.mjs",
    "nsh-pack-resources.mjs",
    "browser-runtime.mts",
    "macos-signing-paths.mjs",
  ]) {
    assert.doesNotMatch(
      fs.readFileSync(join(root, "scripts", file), "utf8"),
      /(?:clients|\.\.)\/gui\b/,
      file,
    );
  }
});

test("build aliases reject --verify before signing or staging", (t) => {
  const { run } = fixture(t);
  for (const mode of ["build", "fast-pack"])
    run(/invalid mode/, mode, "--verify", "--skip-browser");
});

test("assemble and verify the complete inventory, preserving browser framework links", (t) => {
  const { app, put, assemble, verify } = fixture(t);
  const pins = JSON.parse(fs.readFileSync(join(root, "schemas/areal-browser-runtime-v1.json")))
    .properties.pins.properties;
  const manifest = {};
  for (const [key, pin] of Object.entries(pins)) {
    const path = pin.properties.path.const;
    manifest[key] = { path, sha256: sha(put("browser/" + path)) };
  }
  fs.symlinkSync("node", put("browser/link-base") + ".link");
  put("browser/manifest.json", JSON.stringify(manifest));
  assemble(null, "--browser-dir", "browser");
  verify();
  const name = resources + "/build-provenance.json";
  const info = JSON.parse(fs.readFileSync(join(app, name)));
  assert.equal(info.sourceRevision, revision);
  assert.equal(info.executable, executable);
  assert.deepEqual(fs.readdirSync(join(app, "Contents/MacOS")), [executable]);
  assert.match(fs.readFileSync(join(app, plist), "utf8"), /<string>AReaLHarnessNSH<\/string>/);
  assert(!fs.existsSync(join(app, resources, "areal-gui")));
  assert(fs.lstatSync(join(app, resources, "areal-browser/link-base.link")).isSymbolicLink());
  const files = fs
    .readdirSync(app, { recursive: true })
    .filter((p) => p !== name && fs.lstatSync(join(app, p)).isFile());
  assert.deepEqual(info.files, Object.fromEntries(files.map((p) => [p, sha(join(app, p))])));
  assert.ok(info.sha256);
  const bundle = "nsh/bundle.nshc";
  for (const key of [bundle, "areal-core/bin/areal"])
    assert.equal(info.sha256[key], info.files[join(resources, key)]);
  const hashes = info.sha256;
  const tampered = { ...hashes, [bundle]: "bad" };
  for (const sha256 of [undefined, {}, [], tampered, { ...hashes, extra: "bad" }]) {
    fs.writeFileSync(join(app, name), JSON.stringify({ ...info, sha256 }));
    verify(/sha256/);
  }
});

for (const file of [
  "core/bin/areal",
  "raw/Contents/Resources/nsh/bundle.nshc",
  "core/manifest.json",
])
  test("no partial output without " + file, (t) => {
    const { cwd, raw, assemble } = fixture(t);
    fs.unlinkSync(join(cwd, file.replace(/^raw/, raw)));
    assemble(new RegExp(file.split("/").pop()));
    assert.deepEqual(fs.readdirSync(join(cwd, "out")), []);
  });

for (const [name, change, error] of [
  ["one changed byte", (p) => fs.writeFileSync(p.cli, "abd"), /areal-core\/bin\/areal/],
  [
    "wrong plist",
    (p) => fs.writeFileSync(p.plist, fs.readFileSync(p.plist, "utf8").replace(executable, "wrong")),
    /CFBundleExecutable/,
  ],
  ["extra file", (p) => fs.writeFileSync(join(p.app, "extra"), "x"), /extra/],
  ["missing file", (p) => fs.unlinkSync(p.cli), /areal/],
  ["lost execute bit", (p) => fs.chmodSync(p.cli, 0o644), /areal/],
  ["escaping link", (p) => fs.symlinkSync("../..", join(p.app, "escape")), /link/],
])
  test("verify rejects " + name, (t) => {
    const { app, assemble, verify } = fixture(t);
    assemble();
    verify();
    change({ app, plist: join(app, plist), cli: join(app, resources, "areal-core/bin/areal") });
    verify(error);
  });

test("reject symlink inputs before staging side effects", (t) => {
  const { cwd, assemble } = fixture(t);
  fs.symlinkSync("../raw", join(cwd, "core/escape"));
  assemble(/link/);
  assert.deepEqual(fs.readdirSync(join(cwd, "out")), []);
});

test("make pre-review emits JSON and selects only the offline package target", () => {
  const args = ["--no-print-directory", "pre-review", "ARGS=--plan --files " + script];
  const plan = execFileSync("make", args, { cwd: root });
  const commands = JSON.parse(plan)
    .steps.map((step) => step.cmd)
    .filter((cmd) => cmd[0] === "make");
  assert.deepEqual(commands, [["make", "package-nsh-local-test"]]);
});

if (process.platform === "darwin")
  test("ad hoc signature seals the executable and inventory", (t) => {
    const { app, raw, put, assemble, verify } = fixture(t);
    const bytes = fs.readFileSync("/usr/bin/true"),
      files = {};
    put(join(raw, "Contents/MacOS", executable + "Experimental"), bytes);
    for (const path of [
      "bin/areal",
      "libexec/areal/areal-runtime",
      "libexec/areal/areal-runtime-fs",
    ])
      files[path] = sha(put("core/" + path, bytes));
    put("core/manifest.json", JSON.stringify({ files, sourceRevision: revision }));
    assemble(null, "--skip-browser", "--sign-identity", "-");
    verify();
    fs.writeFileSync(join(app, "Contents/MacOS", executable), "broken");
    verify(/codesign/);
  });

test("source bytes invalidate only dependent layers", (t) => {
  const { cwd, put } = fixture(t);
  const paths = [
    "clients/nsh/features/demo.tsx",
    "clients/nsh/ext/x.rs",
    "core/demo.rs",
    "clients/gui/demo.tsx",
    "clients/client-ts/demo.ts",
    "clients/nsh/assets/demo.png",
    "clients/nsh/patches/a.patch",
    "clients/gui/pnpm-lock.yaml",
    "runtime/demo.rs",
    "schemas/demo.json",
    "core/host/assets/builtin-skills/demo.md",
    "scripts/macos-signing-paths.mjs",
    "scripts/browser-runtime.mts",
    "scripts/support/script-ajv.mjs",
  ];
  for (const path of paths) put(path);
  const keys = (extra = {}) => layerKeys(cwd, paths, { lsEnv: {}, ...extra });
  const base = keys();
  const changed = (next) => Object.keys(base).filter((name) => base[name] !== next[name]);
  const shell = ["nsh-shell"],
    core = ["areal-core"],
    browser = ["areal-browser"];
  assert(!("areal-gui" in base));
  const expected = [
    [],
    shell,
    core,
    [],
    [],
    [],
    shell,
    [],
    core,
    core,
    core,
    [...core, ...browser],
    browser,
    browser,
  ];
  for (const [i, path] of paths.entries()) {
    put(path, "abd");
    assert.deepEqual(changed(keys()), expected[i], path);
    put(path);
  }
  assert.deepEqual(changed(keys({ lsEnv: { AREAL_SWARM_V1: "1" } })), shell);
  assert.deepEqual(changed(keys({ browser: "different pins" })), ["areal-browser"]);
  assert.deepEqual(changed(keys({ cli: "different binary" })), shell);
});

test("only bundled browser keys track worker dependencies, build settings and signing inputs", (t) => {
  const { cwd, put } = fixture(t);
  const paths = [
    "runtime/supervisor/src/browser_policy.rs",
    "runtime/host-tools/src/lib.rs",
    "runtime/protocol/src/lib.rs",
    ".cargo/config.toml",
    "Cargo.toml",
    "rust-toolchain.toml",
    "packages/browser-automation/package.json",
    "packages/browser-automation/src/worker.ts",
    "scripts/browser-jit.plist",
  ];
  for (const path of paths) put(path);
  for (const bundled of [false, true]) {
    const key = (extra = {}) => layerKeys(cwd, paths, { bundled, ...extra })["areal-browser"];
    const base = key();
    const changed = paths.filter((path) => {
      put(path, "abd");
      const invalidated = key() !== base;
      put(path);
      return invalidated;
    });
    assert.deepEqual(changed, bundled ? paths : []);
    for (const input of ["identity", "arch", "rust", "flags"])
      assert.equal(key({ [input]: "changed" }) !== base, bundled, input);
  }
});

test("bundled browser key tracks installed playwright-core bytes with unchanged five pins", (t) => {
  const { cwd, put } = fixture(t);
  const paths = Object.fromEntries(
    ["runtime", "node", "chromium", "worker", "provider"].map((name) => [name, put(name)]),
  );
  const library = join(cwd, "node_modules/playwright-core");
  const file = put("node_modules/playwright-core/lib/server/browser.js");
  const key = () => {
    const browser = bundledInputHashes(paths, library);
    for (const name of Object.keys(paths)) assert.equal(browser[name], sha(paths[name]));
    return layerKeys(cwd, [], { bundled: true, browser })["areal-browser"];
  };
  const before = key();
  fs.writeFileSync(file, "abd");
  assert.notEqual(key(), before);
});

test("Longbridge recovers empty and corrupt modules and reclaims interrupted staging", (t) => {
  const { cwd, put } = fixture(t);
  const src = dirname(put("fresh/Cargo.toml"));
  fs.chmodSync(join(src, "Cargo.toml"), 0o664);
  const dir = "nsh-home/nshms/github.com/longbridge/nsh-longbridge";
  const dest = join(cwd, dir, "version");
  put(join(dir, ".building-abc123/partial"));
  put(join(dir, ".trash-abc123/old"));
  put(join(dir, "other/Cargo.toml"));
  fs.mkdirSync(dest);
  const file = join(dest, "Cargo.toml");
  stageLongbridge(src, dest);
  assert.equal(fs.readFileSync(file, "utf8"), "abc");
  assert.equal(fs.statSync(file).mode & 0o777, 0o664);
  assert.deepEqual(fs.readdirSync(dirname(dest)).sort(), ["other", "version"]);
  fs.unlinkSync(file);
  fs.symlinkSync("../../escape", file);
  stageLongbridge(src, dest);
  assert.equal(fs.readFileSync(file, "utf8"), "abc");
  const inode = fs.statSync(file).ino;
  stageLongbridge(src, dest);
  assert.equal(fs.statSync(file).ino, inode);
});

test("failed Longbridge staging leaves the previous module intact", (t) => {
  const { put } = fixture(t);
  const src = dirname(put("fresh/Cargo.toml"));
  const old = put("nsh-home/nshms/version/Cargo.toml", "old");
  const dest = dirname(old);
  const interrupt = (_, [, , out]) => {
    fs.mkdirSync(out);
    throw Error("interrupted");
  };
  assert.throws(() => stageLongbridge(src, dest, interrupt), /interrupted/);
  assert.equal(fs.readFileSync(old, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(dirname(dest)), ["version"]);
});

test("partial, corrupted or modified layers rebuild before use, no-cache always rebuilds", async (t) => {
  const { cwd } = fixture(t);
  const dir = join(cwd, "layers"),
    digest = "a".repeat(64);
  let count = 0;
  const get = (noCache = false) =>
    useLayer(dir, digest, noCache, (path) => {
      fs.mkdirSync(path);
      fs.writeFileSync(join(path, "payload"), String(++count));
    });
  const layer = await get();
  assert.equal(layer.status, "MISS");
  assert.equal((await get()).status, "HIT");
  const file = join(layer.path, "payload"),
    ready = join(dir, digest, ".ready.json");
  for (const corrupt of [
    () => fs.writeFileSync(file, "x"),
    () => fs.unlinkSync(file),
    () => fs.chmodSync(file, 0o700),
    () => fs.writeFileSync(ready, "{"),
    () => fs.unlinkSync(ready),
    () => fs.writeFileSync(join(layer.path, "extra"), "x"),
    () => {
      fs.unlinkSync(file);
      fs.symlinkSync("/", file);
    },
  ]) {
    corrupt();
    assert.equal((await get()).status, "MISS");
    assert.equal(fs.readFileSync(file, "utf8"), String(count));
    assert.equal((await get()).status, "HIT");
  }
  assert.equal((await get(true)).status, "MISS");
  assert.equal(count, 9);
});

test("retention protects active generation and failed builds are never published", async (t) => {
  const { cwd } = fixture(t);
  const dir = join(cwd, "layers");
  const get = (id) =>
    useLayer(dir, id.repeat(64), false, (path) => {
      fs.mkdirSync(path);
      fs.writeFileSync(join(path, "entry"), id);
      if (id === "f") throw Error("interrupted");
    });
  await get("a");
  await get("b");
  await get("a");
  await get("c");
  await assert.rejects(get("f"), /interrupted/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["a".repeat(64), "c".repeat(64)]);
});

test("failed APFS clone discards partial destination and preserves relative links", (t) => {
  const { cwd, put } = fixture(t);
  put("src/file");
  fs.symlinkSync("file", join(cwd, "src/link"));
  const dest = join(cwd, "clone");
  const mode = cloneTree(join(cwd, "src"), dest, (cmd, args) => {
    assert.equal(cmd, "/bin/cp");
    assert.equal(args[0], "-cR");
    put("clone/partial");
    throw Error("unsupported");
  });
  assert.equal(mode, "copy");
  assert.deepEqual(fs.readdirSync(dest).sort(), ["file", "link"]);
  assert.equal(fs.readlinkSync(join(dest, "link")), "file");
});

test("a concurrent writer cannot enter the same stable NSH_HOME", async (t) => {
  const { cwd } = fixture(t);
  await withLock(cwd, async () => {
    await assert.rejects(
      withLock(cwd, () => assert.fail()),
      /locked/,
    );
  });
  await withLock(cwd, () => {});
});

test("cache rejects a changed input receipt and reclaims interrupted generations", async (t) => {
  const { cwd, put } = fixture(t);
  const dir = join(cwd, "layers"),
    digest = "b".repeat(64);
  const build = (path) => {
    fs.mkdirSync(path);
    fs.writeFileSync(join(path, "item"), "1");
  };
  await useLayer(dir, digest, false, build);
  const manifest = join(dir, digest, ".ready.json");
  const receipt = JSON.parse(fs.readFileSync(manifest));
  receipt.digest = "a".repeat(64);
  fs.writeFileSync(manifest, JSON.stringify(receipt));
  put("layers/.building-abc123/stale");
  put("layers/.trash-abc123/stale");
  put("layers/keep/other");
  assert.equal((await useLayer(dir, digest, false, build)).status, "MISS");
  assert.deepEqual(fs.readdirSync(dir).sort(), [digest, "keep"]);
});

test("verify rejects a missing or mixed runtime independent of inventory consistency", (t) => {
  const { app, assemble, verify, put, cwd } = fixture(t);
  assemble();
  const file = join(app, resources, "build-provenance.json");
  const meta = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...meta, browserRuntimeMode: "bundled" }));
  verify(/missing bundled browser/);
  fs.writeFileSync(file, JSON.stringify({ ...meta, browserRuntimeMode: "external" }));
  verify(/missing external browser/);
  put(join(app.slice(cwd.length + 1), resources, "areal-browser-runtime-v1.json"), "{}");
  const name = "areal-browser-runtime-v1.json";
  meta.files[join(resources, name)] = meta.sha256[name] = sha(join(app, resources, name));
  fs.writeFileSync(file, JSON.stringify({ ...meta, browserRuntimeMode: "external" }));
  verify(/external descriptor mismatch/);
});

test("cached runner checks generated Rust and CLI-selected native features before reuse", (t) => {
  const { cwd, put } = fixture(t);
  const wrapper = put(
    "scripts/nsh-pack-cargo.py",
    fs.readFileSync(join(root, "scripts/nsh-pack-cargo.py")),
  );
  put(
    "clients/nsh/scripts/nsh_patch.py",
    fs.readFileSync(join(root, "clients/nsh/scripts/nsh_patch.py")),
  );
  const ws = join(cwd, "clients/nsh/.nsh/rust-describe");
  const manifest = put("clients/nsh/.nsh/rust-describe/Cargo.toml", "[workspace]");
  const lock = put("clients/nsh/.nsh/rust-describe/Cargo.lock");
  const src = put("clients/nsh/.nsh/rust-describe/macos-app/main.rs");
  put(
    "clients/nsh/scripts/nsh-cargo",
    '#!/bin/sh\nmkdir -p "$CARGO_TARGET_DIR/runner"\necho native > "$CARGO_TARGET_DIR/runner/$5"\n',
  );
  const native = join(cwd, "private");
  const invoke = (target, features = "js") =>
    spawnSync(
      "python3",
      [
        wrapper,
        "build",
        "--manifest-path",
        manifest,
        "-p",
        "nsh-app-demo-macos-app",
        "--features",
        features,
        "--profile",
        "runner",
      ],
      {
        cwd: ws,
        encoding: "utf8",
        env: {
          ...process.env,
          AREAL_NSH_PACK_NATIVE: native,
          CARGO_TARGET_DIR: target,
          NSH_MACOS_SOURCE: cwd,
        },
      },
    );
  const first = invoke(join(cwd, "target"));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(invoke(native).status, 0);
  assert.match(invoke(native, "js,plot").stderr, /recipe changed/);
  fs.writeFileSync(src, "abd");
  assert.match(invoke(native).stderr, /recipe changed/);
  fs.writeFileSync(src, "abc");
  fs.unlinkSync(lock);
  assert.match(invoke(native).stderr, /recipe changed/);
});

test("refreshed browser inputs publish only under the final digest", async (t) => {
  const { cwd } = fixture(t);
  const dir = join(cwd, "layers"),
    before = "c".repeat(64),
    after = "d".repeat(64);
  const written = await useLayer(
    dir,
    before,
    false,
    (path) => {
      fs.mkdirSync(path);
      fs.writeFileSync(join(path, "manifest.json"), "fresh");
    },
    () => after,
  );
  assert.equal(written.status, "MISS");
  assert.deepEqual(fs.readdirSync(dir), [after]);
  const cached = await useLayer(dir, after, false, () => assert.fail("unexpected rebuild"));
  assert.equal(cached.status, "HIT");
  assert.equal(fs.readFileSync(join(cached.path, "manifest.json"), "utf8"), "fresh");
});

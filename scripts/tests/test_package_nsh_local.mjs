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
  withTargetProfileLock,
} from "../nsh-local-cache.mjs";
import {
  CORE_PROFILE as FAST_PACK_CORE_PROFILE,
  applyReleaseLocalStripDefaults,
  coreBuildRecipe,
  coreSourceInputHash,
  packEnvFlags,
} from "../nsh-fast-pack.mjs";
import {
  CORE_PROFILE as RESOURCES_CORE_PROFILE,
  buildResources,
  bundledInputs,
  coreBuildEnv,
  defaultCoreTargetDir,
} from "../nsh-pack-resources.mjs";
import { sealApp, verify as verifyApp } from "../package-nsh-local.mjs";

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
    "scripts/nsh-pack-resources.mjs",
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
    [...shell, ...core],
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
    core,
    browser,
    browser,
  ];
  for (const [i, path] of paths.entries()) {
    put(path, "abd");
    assert.deepEqual(changed(keys()), expected[i], path);
    put(path);
  }
  assert.deepEqual(changed(keys({ lsEnv: { AREAL_SWARM_V1: "1" } })), []);
  assert.deepEqual(changed(keys({ browser: "different pins" })), ["areal-browser"]);
  assert.deepEqual(changed(keys({ cli: "different binary" })), shell);
});

test("nsh-shell hashes only packaging runtime scripts and ignores lsEnv toggles", (t) => {
  const { cwd, put } = fixture(t);
  const packagingScripts = [
    "clients/nsh/scripts/nsh.sh",
    "clients/nsh/scripts/nsh-cargo",
    "clients/nsh/scripts/nsh_patch.py",
    "clients/nsh/scripts/nsh_test_cache.py",
    "scripts/nsh-pack-cargo.py",
  ];
  const unrelatedScripts = [
    "clients/nsh/scripts/check-ui-copy.mjs",
    "clients/nsh/scripts/check-ui-copy.test.mjs",
    "clients/nsh/scripts/smoke.sh",
    "clients/nsh/scripts/dev-with-isolated-host.mjs",
  ];
  const paths = [...packagingScripts, ...unrelatedScripts];
  for (const path of paths) put(path);
  const keys = (extra = {}) => layerKeys(cwd, paths, { lsEnv: {}, ...extra });
  const base = keys();
  const changed = (next) => Object.keys(base).filter((name) => base[name] !== next[name]);
  for (const path of unrelatedScripts) {
    put(path, "modified-unrelated");
    assert.deepEqual(changed(keys()), [], path);
    put(path);
  }
  for (const path of packagingScripts) {
    put(path, "modified-packaging");
    assert.deepEqual(changed(keys()), ["nsh-shell"], path);
    put(path);
  }
  assert.deepEqual(changed(keys({ lsEnv: { AREAL_SWARM_V1: "1" } })), []);
  assert.deepEqual(changed(keys({ lsEnv: { AREAL_SWARM_V1: "1", CUSTOM_FLAG: "yes" } })), []);
});

if (process.platform === "darwin")
  test("sealApp applies lsEnv only to staged copy and rejects cached raw.app with LSEnvironment", (t) => {
    const { cwd, raw, put } = fixture(t);
    const cached = join(cwd, raw);
    put(join(raw, resources, "areal-core/bin/areal"));
    put(
      join(raw, resources, "areal-core/manifest.json"),
      JSON.stringify({ sourceRevision: revision }),
    );
    const stageSwarm = join(cwd, "stage-swarm.app");
    cloneTree(cached, stageSwarm);
    sealApp(stageSwarm, { revision, "skip-browser": true }, { AREAL_SWARM_V1: "1" });
    verifyApp(stageSwarm, revision);
    assert.match(fs.readFileSync(join(stageSwarm, plist), "utf8"), /<key>LSEnvironment<\/key>/);
    assert.match(fs.readFileSync(join(stageSwarm, plist), "utf8"), /AREAL_SWARM_V1/);
    assert.doesNotMatch(fs.readFileSync(join(cached, plist), "utf8"), /LSEnvironment/);

    const stagePlain = join(cwd, "stage-plain.app");
    cloneTree(cached, stagePlain);
    sealApp(stagePlain, { revision, "skip-browser": true }, {});
    verifyApp(stagePlain, revision);
    assert.doesNotMatch(fs.readFileSync(join(stagePlain, plist), "utf8"), /LSEnvironment/);

    const polluted = join(cwd, "stage-polluted.app");
    cloneTree(cached, polluted);
    fs.writeFileSync(
      join(polluted, plist),
      fs
        .readFileSync(join(polluted, plist), "utf8")
        .replace("</dict>", "<key>LSEnvironment</key><dict/></dict>"),
    );
    assert.throws(
      () => sealApp(polluted, { revision, "skip-browser": true }, {}),
      /cached raw\.app must not contain LSEnvironment/,
    );
  });

test("areal-core cache key ignores non-Core git HEAD churn and preserves fail-closed provenance", (t) => {
  const { cwd, raw, put, assemble } = fixture(t);
  const paths = ["core/demo.rs", "clients/nsh/features/demo.tsx"];
  for (const path of paths) put(path);
  const revA = "a".repeat(40);
  const revB = "b".repeat(40);
  const inputHash = "1".repeat(64);
  const keysA = layerKeys(cwd, paths, { revision: revA, host: "pin" });
  const keysB = layerKeys(cwd, paths, { revision: revB, host: "pin" });
  assert.deepEqual(keysA, keysB);

  // Assemble mode (non-build) still rejects mismatched Core sourceRevision.
  put("core/manifest.json", JSON.stringify({ sourceRevision: revA }));
  assemble(/Core revision mismatch/, "--skip-browser", "--revision", revB);

  // Fast-pack sealApp allows cached v2 Core from revA on 0-Rust commit revB while preserving honest provenance.
  const app = join(cwd, "fast-pack-reused.app");
  cloneTree(join(cwd, raw), app);
  const arealPath = put(join("fast-pack-reused.app", resources, "areal-core/bin/areal"));
  const coreManifest = {
    manifestVersion: 2,
    sourceRevision: revA,
    workingTree: false,
    coreBuild: {
      sourceRevision: revA,
      workingTree: "false",
      inputHash,
      apiVersion: "areal.core.v1",
      stateVersion: 14,
    },
    files: { "bin/areal": sha(arealPath) },
  };
  const coreManifestPath = put(
    join("fast-pack-reused.app", resources, "areal-core/manifest.json"),
    JSON.stringify(coreManifest),
  );
  sealApp(app, { revision: revB, "skip-browser": true }, {});
  assert.equal(verifyApp(app, revB), revB);
  assert.throws(() => verifyApp(app, revA), /revision mismatch/);
  const provenancePath = join(app, resources, "build-provenance.json");
  const provenance = JSON.parse(fs.readFileSync(provenancePath, "utf8"));
  assert.equal(provenance.sourceRevision, revB);
  assert.equal(provenance.coreSourceRevision, revA);
  assert.equal(provenance.coreInputHash, inputHash);
  // Cached areal-core/manifest.json keeps its compiled revA honestly.
  assert.equal(JSON.parse(fs.readFileSync(coreManifestPath, "utf8")).sourceRevision, revA);

  // Tampering cached provenance must fail closed.
  fs.writeFileSync(
    provenancePath,
    JSON.stringify({ ...provenance, coreInputHash: "2".repeat(64) }),
  );
  assert.throws(() => verifyApp(app, revB), /invalid cached Core provenance/);
  fs.writeFileSync(
    provenancePath,
    JSON.stringify({ ...provenance, coreSourceRevision: "c".repeat(40) }),
  );
  assert.throws(() => verifyApp(app, revB), /Core revision mismatch/);
  const { coreSourceRevision: _dropped, ...dangling } = provenance;
  fs.writeFileSync(provenancePath, JSON.stringify(dangling));
  assert.throws(() => verifyApp(app, revB), /missing Core sourceRevision/);
});

test("canonical Python source_input_hash invalidates areal-core on any tracked Rust file and hits on TS-only commits", async (t) => {
  const { cwd, raw, put } = fixture(t);
  const repo = join(cwd, "repo");
  const writeRepo = (rel, data) => {
    const file = join(repo, rel);
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  };
  const git = (...args) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    }).trim();
  fs.mkdirSync(repo, { recursive: true });
  git("init", "-q");
  writeRepo("core/demo.rs", "pub fn core() -> u32 { 1 }\n");
  writeRepo("clients/nsh/ext/areal-nsh-native/src/auth.rs", "pub fn auth() -> u32 { 1 }\n");
  writeRepo("clients/nsh/features/chat/view.tsx", "export const view = 1;\n");
  git("add", ".");
  git("commit", "-qm", "initial");

  const trackedPaths = () =>
    git("ls-files", "--cached", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
  const hash1 = coreSourceInputHash(repo);
  const keys1 = layerKeys(repo, trackedPaths(), { coreInputHash: hash1, host: "pin" });

  // Unrelated TypeScript-only commit must keep both canonical source_input_hash and areal-core cache key identical.
  writeRepo("clients/nsh/features/chat/view.tsx", "export const view = 2;\n");
  git("add", "clients/nsh/features/chat/view.tsx");
  git("commit", "-qm", "ts-only change");
  const revTs = git("rev-parse", "HEAD");
  const hashTs = coreSourceInputHash(repo);
  assert.equal(hashTs, hash1);
  const keysTs = layerKeys(repo, trackedPaths(), { coreInputHash: hashTs, host: "pin" });
  assert.equal(keysTs["areal-core"], keys1["areal-core"]);

  // Editing a tracked Rust file outside the old JS prefix list must invalidate both canonical source_input_hash and areal-core key.
  writeRepo("clients/nsh/ext/areal-nsh-native/src/auth.rs", "pub fn auth() -> u32 { 2 }\n");
  const hashRust = coreSourceInputHash(repo);
  assert.notEqual(hashRust, hash1);
  const keysRust = layerKeys(repo, trackedPaths(), { coreInputHash: hashRust, host: "pin" });
  assert.notEqual(keysRust["areal-core"], keys1["areal-core"]);
  // Even direct layerKeys() without coreInputHash invalidates areal-core for *.rs files.
  assert.notEqual(
    layerKeys(repo, trackedPaths(), { host: "pin" })["areal-core"],
    layerKeys(repo, trackedPaths(), { host: "pin", coreInputHash: hash1 })["areal-core"],
  );

  // Injecting a stale areal-core/manifest.json with old inputHash must fail closed in sealApp BEFORE signing
  // even if sourceRevision matches current HEAD.
  const staleApp = join(cwd, "stale-core.app");
  cloneTree(join(cwd, raw), staleApp);
  const arealPath = put(join("stale-core.app", resources, "areal-core/bin/areal"));
  put(
    join("stale-core.app", resources, "areal-core/manifest.json"),
    JSON.stringify({
      manifestVersion: 2,
      sourceRevision: revTs,
      workingTree: false,
      coreBuild: {
        sourceRevision: revTs,
        workingTree: "false",
        inputHash: hash1,
        apiVersion: "areal.core.v1",
        stateVersion: 14,
      },
      files: { "bin/areal": sha(arealPath) },
    }),
  );
  assert.throws(
    () => sealApp(staleApp, { revision: revTs, "skip-browser": true }, {}, hashRust),
    /Core manifest inputHash mismatch/,
  );
  // Matching current canonical hash passes sealApp + verify.
  sealApp(staleApp, { revision: revTs, "skip-browser": true }, {}, hash1);
  assert.equal(verifyApp(staleApp, revTs), revTs);

  // buildResources also fails closed immediately when a cached areal-core manifest has stale inputHash.
  const stage = join(cwd, "stage-stale");
  const res = join(cwd, "res-stale");
  fs.mkdirSync(stage, { recursive: true });
  fs.mkdirSync(join(res, "areal-core"), { recursive: true });
  fs.writeFileSync(
    join(res, "areal-core/manifest.json"),
    JSON.stringify({ manifestVersion: 2, coreBuild: { inputHash: hash1 } }),
  );
  await assert.rejects(
    buildResources({
      env: { CARGO_HOME: join(cwd, "cargo-home") },
      args: { "skip-browser": true },
      stage,
      res,
      materialize: async () => {},
      options: { bundled: false, coreInputHash: hashRust },
      digests: {},
      keys: () => ({}),
      run: () => assert.fail("unexpected run on cache hit"),
    }),
    /Core manifest inputHash mismatch/,
  );
});

test("withTargetProfileLock serializes concurrent runs across distinct --cache-dir values and realpath aliases", async (t) => {
  const { cwd } = fixture(t);
  const sharedTarget = join(cwd, "shared-targets");
  const aliasTarget = join(cwd, "target-alias");
  fs.mkdirSync(sharedTarget, { recursive: true });
  fs.symlinkSync(sharedTarget, aliasTarget);
  const cacheA = join(cwd, "cache-a");
  const cacheB = join(cwd, "cache-b");
  const eventsFile = join(cwd, "events.log");
  const cacheModule = join(root, "scripts/nsh-local-cache.mjs");
  const workerScript = join(cwd, "lock-worker.mjs");
  fs.writeFileSync(
    workerScript,
    `import fs from "node:fs";
import { withLock, withTargetProfileLock } from ${JSON.stringify(cacheModule)};
const [id, cacheDir, targetDir, eventsFile] = process.argv.slice(2);
await withLock(cacheDir, async () => {
  await withTargetProfileLock(targetDir, "release-local", async () => {
    fs.appendFileSync(eventsFile, "enter:" + id + "\\n");
    await new Promise((r) => setTimeout(r, 150));
    fs.appendFileSync(eventsFile, "exit:" + id + "\\n");
  });
});
`,
  );
  const { spawn } = await import("node:child_process");
  const runWorker = (id, cacheDir, targetDir) =>
    new Promise((resolveExit, reject) => {
      const child = spawn(process.execPath, [workerScript, id, cacheDir, targetDir, eventsFile], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code === 0) resolveExit();
        else reject(new Error(`worker ${id} failed (${code}): ${stderr}`));
      });
    });
  await Promise.all([runWorker("1", cacheA, sharedTarget), runWorker("2", cacheB, aliasTarget)]);
  const events = fs.readFileSync(eventsFile, "utf8").trim().split("\n");
  assert.equal(events.length, 4);
  assert(
    JSON.stringify(events) === JSON.stringify(["enter:1", "exit:1", "enter:2", "exit:2"]) ||
      JSON.stringify(events) === JSON.stringify(["enter:2", "exit:2", "enter:1", "exit:1"]),
    "concurrent target/profile lock overlapped: " + JSON.stringify(events),
  );
});

test("an ordinary Cargo writer during package pre-hashing cannot replace a Core helper", async (t) => {
  const { cwd, put } = fixture(t);
  const stage = join(cwd, "stage");
  fs.mkdirSync(stage);
  const shared = join(cwd, "cargo-home/targets");
  const out = join(cwd, "out-core");
  const env = {
    ...process.env,
    CARGO_HOME: join(cwd, "cargo-home"),
    AREAL_BUILD_LOCK_PREFIX: join(cwd, "build-lock"),
  };
  delete env.CARGO_TARGET_DIR;
  env.CARGO_BUILD_BUILD_DIR = join(cwd, "A/target");
  delete env.AREAL_PREBUILT_CORE;
  delete env.AREAL_BROWSER_RUNTIME_DIR;
  delete env.AREAL_BROWSER_RUNTIME_PIN;
  for (const generation of ["A", "B"]) {
    put(
      generation + "/Cargo.toml",
      '[package]\nname="areal-runtime-fs"\nversion="0.1.0-' +
        generation +
        '"\nedition="2021"\n[profile.release-local]\ninherits="release"\n',
    );
    put(generation + "/src/main.rs", 'fn main() { println!("generation ' + generation + '"); }');
  }
  const helper = "release-local/areal-runtime-fs";
  let built;
  await buildResources({
    env,
    args: { "skip-browser": true },
    stage,
    materialize: (_, build) => build(out),
    options: {},
    run(runEnv, cmd, script, ...args) {
      if (script === "scripts/prepare-runtime-shell.py") return;
      if (script === "scripts/local-cargo.py") {
        execFileSync(
          cmd,
          [join(root, script), "build", "--offline", "--profile", "release-local"],
          {
            cwd: join(cwd, "A"),
            env: runEnv,
          },
        );
        built = sha(join(runEnv.CARGO_TARGET_DIR, helper));
        return;
      }
      assert.equal(script, "scripts/package.py");
      // Exercise the real snapshot loop with fixture siblings on the shell-free Linux branch.
      const driver = `
import json, os, subprocess, sys
from pathlib import Path
sys.path.insert(0, "scripts")
import package
package.platform.system = lambda: "Linux"
package.platform.machine = lambda: "x86_64"
root = Path.cwd()
source = Path(sys.argv[sys.argv.index("--target-dir") + 1]).resolve() / "release-local"
info = dict(package.bundle_info(root), workingTree="false", inputHash=package.source_input_hash(root),
            sourceRevision=subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip())
cli = source / "areal"
cli.write_text("#!/bin/sh\\necho '" + json.dumps(info) + "'\\n")
cli.chmod(0o755)
for name in ("areal-runtime", "areal-runtime-reaper"):
    (source / name).write_bytes(b"A")
read = Path.read_bytes
def publish_after_cli(path):
    data = read(path)
    if path == cli:
        Path.read_bytes = read
        writer = dict(os.environ, CARGO_TARGET_DIR=os.environ["SHARED"])
        writer.pop("CARGO_BUILD_BUILD_DIR", None)
        subprocess.run([sys.executable, root / "scripts/local-cargo.py", "build", "--offline",
                        "--profile", "release-local", "-p", "areal-runtime-fs"],
                       cwd=os.environ["PRODUCER"], env=writer, check=True)
    return data
Path.read_bytes = publish_after_cli
package.main()
`;
      execFileSync(cmd, ["-c", driver, ...args], {
        cwd: root,
        env: { ...runEnv, SHARED: shared, PRODUCER: join(cwd, "B") },
      });
    },
  });
  assert.notEqual(sha(join(shared, helper)), built);
  assert.equal(sha(join(out, "libexec/areal/areal-runtime-fs")), built);
});

test("older main packages its own same-version CLI and helper before and after removing feat", async (t) => {
  const { cwd, put } = fixture(t);
  const main = join(cwd, "main"),
    feat = join(cwd, "feat");
  const env = {
    ...process.env,
    CARGO_HOME: join(cwd, "cargo-home"),
    CARGO_NET_OFFLINE: "true",
    AREAL_BUILD_LOCK_PREFIX: join(cwd, "build-lock"),
  };
  for (const name of [
    "CARGO_TARGET_DIR",
    "CARGO_BUILD_BUILD_DIR",
    "AREAL_PREBUILT_CORE",
    "AREAL_BROWSER_RUNTIME_DIR",
    "AREAL_BROWSER_RUNTIME_PIN",
  ])
    delete env[name];
  const git = (dir, ...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.org",
        "-c",
        "user.name=Test",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: dir, encoding: "utf8", stdio: "pipe" },
    ).trim();
  put("main/.gitignore", "/target/\n__pycache__/\n");
  for (const file of [
    "scripts/nsh-pack-resources.mjs",
    "scripts/package.py",
    "rust-toolchain.toml",
    "LICENSE",
  ])
    put("main/" + file, fs.readFileSync(join(root, file)));
  for (const file of ["browser-runtime.mts", "nsh-local-cache.mjs", "package-nsh-local.mjs"])
    fs.symlinkSync(join(root, "scripts", file), join(main, "scripts", file));
  put("main/schemas/areal-core-v1.json", '{"apiVersion":"test"}');
  put("main/core/engine/src/store.rs", "pub(crate) const STATE_VERSION: u32 = 42;\n");
  put(
    "main/Cargo.toml",
    '[workspace]\nmembers=["cli","runtime","fs"]\nresolver="2"\n[profile.release-local]\ninherits="release"\n',
  );
  for (const [dir, name] of [
    ["cli", "areal-cli"],
    ["runtime", "areal-runtime"],
    ["fs", "areal-runtime-fs"],
  ]) {
    put(
      "main/" + dir + "/Cargo.toml",
      '[package]\nname="' +
        name +
        '"\nversion="0.1.0"\nedition="2021"\n' +
        (dir === "cli" ? '[[bin]]\nname="areal"\npath="src/main.rs"\n' : ""),
    );
  }
  // The CLI tracks an absolute input, whereas the plain helper uses Cargo's relative dep-info.
  put(
    "main/cli/build.rs",
    `fn main() {
    println!("cargo:rerun-if-changed={}/fs/src/main.rs", std::env::current_dir().unwrap().parent().unwrap().display());
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    std::fs::write(out.join("info"), std::env::var("FIXTURE_INFO").unwrap()).unwrap();
}`,
  );
  put(
    "main/cli/src/main.rs",
    'fn main() { println!("{}", include_str!(concat!(env!("OUT_DIR"), "/info"))); }',
  );
  put("main/runtime/src/main.rs", "fn main() {}");
  put("main/fs/src/main.rs", 'fn main() { println!("helper MAIN"); }');
  execFileSync("cargo", ["generate-lockfile", "--offline"], {
    cwd: main,
    env: coreBuildEnv(env, join(cwd, "lockfile")),
  });
  git(main, "init", "-b", "main");
  git(main, "add", ".");
  git(main, "commit", "-m", "main");
  git(main, "worktree", "add", "-b", "feat", feat);
  put("feat/fs/src/main.rs", 'fn main() { println!("helper FEAT"); }');
  git(feat, "commit", "-am", "feat");
  const now = Date.now() / 1000;
  for (const [dir, age] of [
    [main, 100],
    [feat, 10],
  ])
    for (const file of git(dir, "ls-files")
      .split("\n")
      .filter((f) => f.endsWith(".rs")))
      fs.utimesSync(join(dir, file), now - age, now - age);

  async function pack(dir, label) {
    const { buildResources } = await import(join(dir, "scripts/nsh-pack-resources.mjs"));
    const stage = fs.mkdtempSync(join(cwd, "stage-")),
      out = join(stage, "core");
    const info = {
      apiVersion: "test",
      stateVersion: 42,
      workingTree: "false",
      sourceRevision: git(dir, "rev-parse", "HEAD"),
      inputHash: coreSourceInputHash(dir, env),
    };
    await buildResources({
      env: { ...env, FIXTURE_INFO: JSON.stringify(info) },
      stage,
      args: { "skip-browser": true },
      options: {},
      materialize: (_, build) => build(out),
      run(runEnv, cmd, script, ...args) {
        const options = { cwd: dir, env: runEnv, stdio: "pipe" };
        if (script === "scripts/prepare-runtime-shell.py") return;
        if (script === "scripts/local-cargo.py")
          return execFileSync(cmd, [join(root, script), ...args], options);
        assert.equal(script, "scripts/package.py");
        const source = join(runEnv.CARGO_TARGET_DIR, "release-local");
        fs.copyFileSync(join(source, "areal-runtime"), join(source, "areal-runtime-reaper"));
        execFileSync(
          cmd,
          [
            "-c",
            'import sys; sys.path.insert(0,"scripts"); import package; package.platform.system=lambda:"Linux"; package.platform.machine=lambda:"x86_64"; package.main()',
            ...args,
          ],
          options,
        );
      },
    });
    const run = (file) =>
      execFileSync(join(out, file), ["build-info"], { encoding: "utf8" }).trim();
    assert.deepEqual(JSON.parse(run("bin/areal")), info);
    assert.equal(run("libexec/areal/areal-runtime-fs"), "helper " + label);
  }
  await pack(feat, "FEAT");
  await t.test("while feat exists", () => pack(main, "MAIN"));
  git(main, "worktree", "remove", "feat");
  await t.test("after feat is removed", () => pack(main, "MAIN"));
});

test("Core selects stock Cargo with or without rustup and handles a missing PATH", (t) => {
  const { cwd, put } = fixture(t);
  const standalone = dirname(put("standalone/cargo", "#!/bin/sh\necho 'cargo 1.100.0'\n"));
  const target = join(cwd, "target");
  assert.equal(coreBuildEnv({ PATH: standalone }, target).PATH, standalone);
  const bin = dirname(put("bin/rustup", '#!/bin/sh\necho "$STOCK"\n'));
  const env = { PATH: bin, STOCK: join(standalone, "cargo") };
  for (const probe of ["exit 97", "echo 'cargo 1.102.0 (huacnlee/cargo)'"]) {
    put("bin/cargo", "#!/bin/sh\n" + probe + "\n");
    assert.equal(coreBuildEnv(env, target).PATH, standalone + ":" + bin);
  }
  assert.doesNotMatch(coreBuildEnv({}, target).PATH, /(^|:)undefined(:|$)/);
});

test("fast-pack scopes intermediates per worktree and isolates release-local outputs with AMFI STRIP=none", async (t) => {
  assert.equal(FAST_PACK_CORE_PROFILE, "release-local");
  assert.equal(RESOURCES_CORE_PROFILE, "release-local");

  const stripped = applyReleaseLocalStripDefaults({});
  assert.equal(stripped.CARGO_PROFILE_RELEASE_LOCAL_STRIP, "none");
  assert.equal(stripped.CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP, "none");
  assert.equal(stripped.CARGO_PROFILE_RUNNER_LTO, "off");
  assert.equal(stripped.CARGO_PROFILE_RUNNER_CODEGEN_UNITS, "16");
  assert.equal(stripped.CARGO_PROFILE_RUNNER_STRIP, "none");
  assert.equal(stripped.CARGO_PROFILE_RUNNER_BUILD_OVERRIDE_STRIP, "none");
  const customStrip = applyReleaseLocalStripDefaults({
    CARGO_PROFILE_RELEASE_LOCAL_STRIP: "debuginfo",
    CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP: "symbols",
    CARGO_PROFILE_RUNNER_LTO: "fat",
    CARGO_PROFILE_RUNNER_CODEGEN_UNITS: "1",
    CARGO_PROFILE_RUNNER_STRIP: "true",
    CARGO_PROFILE_RUNNER_BUILD_OVERRIDE_STRIP: "symbols",
  });
  assert.equal(customStrip.CARGO_PROFILE_RELEASE_LOCAL_STRIP, "debuginfo");
  assert.equal(customStrip.CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP, "symbols");
  assert.equal(customStrip.CARGO_PROFILE_RUNNER_LTO, "fat");
  assert.equal(customStrip.CARGO_PROFILE_RUNNER_CODEGEN_UNITS, "1");
  assert.equal(customStrip.CARGO_PROFILE_RUNNER_STRIP, "true");
  assert.equal(customStrip.CARGO_PROFILE_RUNNER_BUILD_OVERRIDE_STRIP, "symbols");

  const recipe = JSON.parse(coreBuildRecipe(applyReleaseLocalStripDefaults({ ...process.env })));
  assert.equal(recipe.profile, "release-local");
  assert.equal(recipe.flags.CARGO_PROFILE_RELEASE_LOCAL_STRIP, "none");
  assert.equal(recipe.flags.CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP, "none");

  const { cwd } = fixture(t);
  const fakeHome = join(cwd, "home");
  assert.equal(defaultCoreTargetDir({}, fakeHome), resolve(join(fakeHome, ".cargo/targets")));
  assert.equal(
    defaultCoreTargetDir({ CARGO_HOME: join(cwd, "cargo-home") }, fakeHome),
    resolve(join(cwd, "cargo-home/targets")),
  );

  // Keep Cargo fingerprints local without mutating the caller or dropping sccache settings.
  const privateTarget = join(cwd, "private-target");
  const callerEnv = {
    PATH: process.env.PATH,
    CARGO_HOME: join(cwd, "cargo-home"),
    RUSTC_WRAPPER: "/opt/homebrew/bin/sccache",
    SCCACHE_DIR: join(cwd, "sccache"),
    SCCACHE_CACHE_SIZE: "20G",
    AREAL_ENABLE_SCCACHE: "1",
  };
  const resolvedDefault = coreBuildEnv(callerEnv, privateTarget);
  assert.equal(callerEnv.CARGO_TARGET_DIR, undefined);
  assert.equal(resolvedDefault.CARGO_TARGET_DIR, privateTarget);
  assert.equal(resolvedDefault.CARGO_BUILD_BUILD_DIR, join(root, "target"));
  assert.doesNotMatch(
    execFileSync("cargo", ["--version"], { cwd: root, env: resolvedDefault, encoding: "utf8" }),
    /huacnlee/,
  );
  assert.equal(resolvedDefault.RUSTC_WRAPPER, "/opt/homebrew/bin/sccache");
  assert.equal(resolvedDefault.SCCACHE_DIR, join(cwd, "sccache"));
  assert.equal(resolvedDefault.SCCACHE_CACHE_SIZE, "20G");
  assert.equal(resolvedDefault.AREAL_ENABLE_SCCACHE, "1");
  assert.equal(resolvedDefault.CARGO_PROFILE_RELEASE_LOCAL_STRIP, "none");
  assert.equal(resolvedDefault.CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP, "none");

  // An explicit shared target never becomes the output directory for a Core build.
  const explicitTarget = join(cwd, "explicit-target");
  const resolvedExplicit = coreBuildEnv(
    { ...callerEnv, CARGO_TARGET_DIR: explicitTarget },
    privateTarget,
  );
  assert.equal(resolvedExplicit.CARGO_BUILD_BUILD_DIR, join(root, "target"));
  assert.equal(
    coreBuildEnv({ ...callerEnv, CARGO_BUILD_BUILD_DIR: explicitTarget }, privateTarget)
      .CARGO_BUILD_BUILD_DIR,
    explicitTarget,
  );
  assert.equal(resolvedExplicit.CARGO_TARGET_DIR, privateTarget);

  // Hold the shared target lock while preparing, building and packaging one private generation.
  const calls = [];
  const stage = join(cwd, "stage");
  const res = join(cwd, "res");
  fs.mkdirSync(stage, { recursive: true });
  fs.mkdirSync(res, { recursive: true });
  const sharedTarget = resolve(join(cwd, "cargo-home/targets"));
  const probeTargetLock = () => {
    const lockPath = join(fs.realpathSync(sharedTarget), ".areal-pack-release-local.lock");
    const result = spawnSync(
      "python3",
      [
        "-c",
        "import fcntl, sys; f = open(sys.argv[1], 'r+'); fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)",
        lockPath,
      ],
      { encoding: "utf8" },
    );
    return result.status === 0;
  };
  await buildResources({
    env: callerEnv,
    args: { "skip-browser": true },
    stage,
    res,
    materialize: async (layer, build) => {
      assert.equal(layer, "areal-core");
      await build(join(res, "areal-core"));
    },
    options: { bundled: false },
    digests: {},
    keys: () => ({}),
    run: (runEnv, cmd, ...argv) => {
      assert.equal(
        probeTargetLock(),
        false,
        "target/profile lock must be held during " + argv.join(" "),
      );
      calls.push({ runEnv, cmd, argv });
    },
  });
  assert.equal(
    probeTargetLock(),
    true,
    "target/profile lock must be released after buildResources",
  );
  assert.equal(calls.length, 3);
  const expectedTarget = calls[1].runEnv.CARGO_TARGET_DIR;
  assert.equal(dirname(expectedTarget), fs.realpathSync(stage));
  for (const { runEnv } of calls) {
    assert.equal(runEnv.CARGO_BUILD_BUILD_DIR, join(root, "target"));
    assert.equal(runEnv.CARGO_TARGET_DIR, expectedTarget);
  }
  assert.equal(calls[0].cmd, "python3");
  assert.deepEqual(calls[0].argv, [
    "scripts/prepare-runtime-shell.py",
    "--profile",
    "release-local",
    "--target-dir",
    expectedTarget,
  ]);
  assert.equal(calls[1].cmd, "python3");
  assert.deepEqual(calls[1].argv, [
    "scripts/local-cargo.py",
    "build",
    "--locked",
    "--profile",
    "release-local",
    "-p",
    "areal-cli",
    "-p",
    "areal-runtime",
    "-p",
    "areal-runtime-fs",
    "--timings",
  ]);
  assert.equal(calls[1].runEnv.RUSTC_WRAPPER, "/opt/homebrew/bin/sccache");
  assert.equal(calls[1].runEnv.CARGO_PROFILE_RELEASE_LOCAL_STRIP, "none");
  assert.equal(calls[1].runEnv.CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP, "none");
  assert.equal(calls[2].cmd, "python3");
  assert.deepEqual(calls[2].argv, [
    "scripts/package.py",
    "--profile",
    "release-local",
    "--target-dir",
    expectedTarget,
    "--unsigned-local",
    "--output",
    join(res, "areal-core"),
  ]);

  const prebuilt = [];
  await buildResources({
    env: { AREAL_PREBUILT_CORE: "1", CARGO_TARGET_DIR: explicitTarget },
    args: { "skip-browser": true },
    stage,
    res,
    materialize: (_, build) => build(join(res, "prebuilt")),
    options: {},
    run: (runEnv, cmd, ...argv) => prebuilt.push({ runEnv, cmd, argv }),
  });
  assert.equal(prebuilt.length, 1);
  assert.equal(prebuilt[0].argv[0], "scripts/package.py");
  assert.equal(prebuilt[0].runEnv.CARGO_TARGET_DIR, explicitTarget);
  assert.equal(prebuilt[0].argv[prebuilt[0].argv.indexOf("--target-dir") + 1], explicitTarget);

  // Verify bundledInputs reads <targetDir>/release-local/areal-browser-worker when playwright-core is installed.
  if (fs.existsSync(join(root, "packages/browser-automation/node_modules/playwright-core"))) {
    const workerTarget = join(cwd, "worker-target");
    const workerBin = join(workerTarget, "release-local/areal-browser-worker");
    fs.mkdirSync(dirname(workerBin), { recursive: true });
    fs.writeFileSync(workerBin, "worker-bytes-v1");
    const before = bundledInputs(workerTarget, "release-local");
    assert.equal(before.runtime, sha(workerBin));
    fs.writeFileSync(workerBin, "worker-bytes-v2");
    const after = bundledInputs(workerTarget, "release-local");
    assert.equal(after.runtime, sha(workerBin));
    assert.notEqual(before.runtime, after.runtime);
  }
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
    "scripts/nsh-pack-resources.mjs",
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

test("runner profile overrides change nsh-shell cache keys via packEnvFlags", (t) => {
  const { cwd, put } = fixture(t);
  const paths = ["clients/nsh/nsh.json"];
  put(paths[0], "{}");

  const defaultEnv = applyReleaseLocalStripDefaults({});
  const baseFlags = packEnvFlags(defaultEnv);
  assert.deepEqual(
    Object.fromEntries(baseFlags),
    {
      CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP: "none",
      CARGO_PROFILE_RELEASE_LOCAL_STRIP: "none",
      CARGO_PROFILE_RUNNER_BUILD_OVERRIDE_STRIP: "none",
      CARGO_PROFILE_RUNNER_CODEGEN_UNITS: "16",
      CARGO_PROFILE_RUNNER_LTO: "off",
      CARGO_PROFILE_RUNNER_STRIP: "none",
    },
  );
  const baseKey = layerKeys(cwd, paths, { flags: baseFlags })["nsh-shell"];

  for (const [key, value] of [
    ["CARGO_PROFILE_RUNNER_LTO", "fat"],
    ["CARGO_PROFILE_RUNNER_CODEGEN_UNITS", "1"],
    ["CARGO_PROFILE_RUNNER_STRIP", "true"],
    ["CARGO_PROFILE_RUNNER_BUILD_OVERRIDE_STRIP", "true"],
  ]) {
    const overrideEnv = applyReleaseLocalStripDefaults({ [key]: value });
    assert.equal(overrideEnv[key], value);
    const overrideKey = layerKeys(cwd, paths, { flags: packEnvFlags(overrideEnv) })["nsh-shell"];
    assert.notEqual(overrideKey, baseKey, `${key}=${value} must produce distinct nsh-shell key`);
  }
});

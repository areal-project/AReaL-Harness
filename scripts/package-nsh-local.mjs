#!/usr/bin/env node
// build --output NEW.app --sign-identity ID [--swarm-v1] [--ls-env KEY=VAL] [--bundle-browser]
// [--cache-dir DIR] [--no-cache]。默认仅封装 Host 共享运行时的已签名描述文件。
// make nsh-package-local OUT=新目录，或用 assemble --nsh-app RAW.app --core-dir CORE
// (--browser-dir BROWSER|--skip-browser) --out-dir DIR --revision SHA
// [--sign-identity ID]。verify --app APP [--revision SHA] 仅核对本地内容与声明的一致性。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fastPack } from "./nsh-fast-pack.mjs";
import { signCoreTools, signNativeBrowser } from "./macos-signing-paths.mjs";

const run = (cmd, argv, options) => execFileSync(cmd, argv, { stdio: "pipe", ...options });
const root = resolve(import.meta.dirname, "..");
const executable = "AReaLHarnessNSH";
const main = "Contents/MacOS/" + executable;
const resources = "Contents/Resources/";
const record = resources + "build-provenance.json";
const seal = "Contents/_CodeSignature/CodeResources";
const read = (path) => JSON.parse(fs.readFileSync(path, "utf8"));
const write = (path, obj) => fs.writeFileSync(path, JSON.stringify(obj, null, 2) + "\n");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

function required(path, exec = false) {
  const stat = fs.lstatSync(path);
  assert(stat.isFile() && stat.size && (!exec || stat.mode & 0o111), "invalid file: " + path);
  if (exec) fs.accessSync(path, fs.constants.X_OK);
}

function plist(app, normalize = false) {
  const file = join(app, "Contents/Info.plist");
  required(file);
  const xml = fs.readFileSync(file, "utf8");
  const key = /(<key>CFBundleExecutable<\/key>\s*<string>)([\w.-]+)<\/string>/g;
  const matches = [...xml.matchAll(key)];
  assert.equal(matches.length, 1, "invalid CFBundleExecutable");
  const old = matches[0][2];
  if (normalize && old !== executable) {
    const src = join(app, "Contents/MacOS", old);
    required(src, true);
    assert(!fs.existsSync(join(app, main)), "duplicate executable");
    fs.renameSync(src, join(app, main));
    fs.writeFileSync(file, xml.replace(key, `$1${executable}</string>`));
  } else assert.equal(old, executable, "wrong CFBundleExecutable");
  const query = ["-extract", "CFBundleExecutable", "raw", file];
  if (process.platform === "darwin")
    assert.equal(run("/usr/bin/plutil", query).toString().trim(), executable);
}

// Chromium 框架用相对链接，链接目标单独记录，遍历和复制都不沿链接递归。
function linkTarget(path, browser) {
  const target = fs.readlinkSync(path);
  assert(
    browser &&
      !isAbsolute(target) &&
      !target.split("/").includes("..") &&
      fs.realpathSync(path).startsWith(fs.realpathSync(browser) + "/"),
    "unsafe link: " + path,
  );
  return target;
}

function copy(src, dest, browser = false) {
  assert(fs.lstatSync(src).isDirectory(), "invalid directory: " + src);
  assert(!fs.lstatSync(dest, { throwIfNoEntry: false }), "already exists: " + dest);
  fs.cpSync(src, dest, {
    recursive: true,
    verbatimSymlinks: true,
    filter(path) {
      const stat = fs.lstatSync(path);
      if (stat.isSymbolicLink()) linkTarget(path, browser && src);
      else assert(stat.isFile() || stat.isDirectory(), "unsafe input: " + path);
      return true;
    },
  });
}

export function inventory(app, signed) {
  const files = Object.create(null),
    links = {};
  const browser = resources + "areal-browser/";
  function visit(dir) {
    for (const leaf of fs.readdirSync(join(app, dir)).sort()) {
      const name = join(dir, leaf),
        path = join(app, name);
      const entry = fs.lstatSync(path);
      if (entry.isDirectory()) visit(name);
      else if (entry.isSymbolicLink())
        links[name] = linkTarget(path, name.startsWith(browser) && join(app, browser));
      else {
        assert(entry.isFile(), "unsafe file: " + path);
        // 外层签名封印清单，又改写主程序与 CodeResources。这两项交给严格签名校验，避免循环摘要。
        if (name !== record && !(signed && [main, seal].includes(name)))
          files[name] = sha(fs.readFileSync(path));
      }
    }
  }
  visit("");
  const sha256 = Object.fromEntries(
    Object.keys(files)
      .filter((name) => name.startsWith(resources))
      .sort()
      .map((name) => [name.slice(resources.length), files[name]]),
  );
  return { files, links, sha256 };
}

const pins = read(join(root, "schemas/areal-browser-runtime-v1.json")).properties.pins.properties;
function browserPins(directory) {
  const result = {};
  for (const [key, pin] of Object.entries(pins)) {
    const path = pin.properties.path.const;
    required(join(directory, path), true);
    result[key] = { path, sha256: sha(fs.readFileSync(join(directory, path))) };
  }
  return result;
}

export function verify(app, revision) {
  app = resolve(app);
  assert(fs.lstatSync(app).isDirectory(), "invalid app");
  const signed = fs.existsSync(join(app, seal));
  const actual = inventory(app, signed);
  plist(app);
  required(join(app, main), true);
  const res = join(app, resources);
  assert(
    !fs.lstatSync(join(res, "areal-gui"), { throwIfNoEntry: false }),
    "unexpected GUI resources",
  );
  const inputs = "nsh/app.json nsh/bundle.nshc areal-core/manifest.json";
  for (const file of inputs.split(" ")) required(join(res, file));
  required(join(res, "areal-core/bin/areal"), true);
  const info = read(join(app, record));
  assert(
    typeof info.sourceRevision === "string" && /^[a-f0-9]{7,40}$/.test(info.sourceRevision),
    "invalid revision",
  );
  if (revision) assert.equal(info.sourceRevision, revision, "revision mismatch");
  assert.equal(info.executable, executable);
  assert.equal(info.signed, signed);
  for (const name of new Set([...Object.keys(actual.files), ...Object.keys(info.files)]))
    assert.equal(actual.files[name], info.files[name], "inventory mismatch: " + name);
  assert.deepEqual(info.sha256, actual.sha256, "sha256 mismatch");
  assert.deepEqual(actual.links, info.links, "link mismatch");
  const core = read(join(res, "areal-core/manifest.json"));
  if (core.manifestVersion === 2) {
    assert(
      typeof core.sourceRevision === "string" &&
        /^[a-f0-9]{7,40}$/.test(core.sourceRevision) &&
        core.coreBuild &&
        core.coreBuild.sourceRevision === core.sourceRevision &&
        typeof core.coreBuild.inputHash === "string" &&
        /^[a-f0-9]{64}$/.test(core.coreBuild.inputHash) &&
        (core.coreBuild.workingTree === "true" || core.coreBuild.workingTree === "false") &&
        (core.coreBuild.workingTree === "true") === core.workingTree,
      "Core build identity mismatch",
    );
  }
  if (info.coreInputHash !== undefined)
    assert(info.coreSourceRevision !== undefined, "missing Core sourceRevision");
  if (info.coreSourceRevision !== undefined) {
    assert(
      typeof info.coreSourceRevision === "string" &&
        /^[a-f0-9]{7,40}$/.test(info.coreSourceRevision),
      "invalid Core revision",
    );
    assert(
      core.manifestVersion === 2 &&
        typeof core.coreBuild?.inputHash === "string" &&
        /^[a-f0-9]{64}$/.test(core.coreBuild.inputHash) &&
        info.coreInputHash === core.coreBuild.inputHash,
      "invalid cached Core provenance",
    );
    assert.equal(core.sourceRevision, info.coreSourceRevision, "Core revision mismatch");
  } else if (core.sourceRevision) {
    assert.equal(core.sourceRevision, info.sourceRevision, "Core revision mismatch");
  }
  for (const [name, hash] of Object.entries(core.files ?? {}))
    assert.equal(actual.files[resources + "areal-core/" + name], hash, "Core mismatch: " + name);
  const browser = join(res, "areal-browser");
  if (fs.existsSync(browser)) {
    assert.deepEqual(
      read(join(browser, "manifest.json")),
      browserPins(browser),
      "browser pin mismatch",
    );
    assert(!fs.existsSync(join(res, "areal-browser-runtime-v1.json")), "mixed browser modes");
  }
  if (
    info.browserRuntimeMode === "external" ||
    fs.existsSync(join(res, "areal-browser-runtime-v1.json"))
  ) {
    assert.equal(info.browserRuntimeMode, "external");
    assert(!fs.existsSync(browser), "unexpected bundled browser");
    const file = join(res, "areal-browser-runtime-v1.json");
    assert(fs.existsSync(file), "missing external browser descriptor");
    const config = read(join(root, "schemas/browser-runtime-pin.json"));
    assert.equal(
      sha(fs.readFileSync(file)),
      config.descriptorSha256,
      "external descriptor mismatch",
    );
    run(process.execPath, [join(root, "scripts/nsh-pack-resources.mjs"), res]);
  } else if (info.browserRuntimeMode) {
    assert.equal(info.browserRuntimeMode, "bundled");
    assert(fs.existsSync(browser), "missing bundled browser");
  }
  if (signed) run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  return info.sourceRevision;
}

export async function signCore(directory, identity) {
  const file = join(directory, "manifest.json");
  const manifest = read(file);
  const opts = { identity, run, timestamp: false };
  await signCoreTools({ ...opts, directory, manifest });
  manifest.signing = "local signing only";
  write(file, manifest);
}

export async function signBrowser(browser, identity) {
  await signNativeBrowser(
    { identity, run, timestamp: false, directory: browser },
    browserPins(browser),
  );
  write(join(browser, "manifest.json"), browserPins(browser));
}

function assembleInputs(args, app) {
  copy(args["nsh-app"], app);
  plist(app, true);
  const res = join(app, resources);
  copy(args["core-dir"], join(res, "areal-core"));
  const browser = args["browser-dir"];
  assert(!!browser !== !!args["skip-browser"], "expected --browser-dir or --skip-browser");
  if (browser) {
    const dir = join(res, "areal-browser");
    copy(browser, dir, true);
    assert.deepEqual(read(join(dir, "manifest.json")), browserPins(dir), "browser pin mismatch");
    return dir;
  }
}

export function sealApp(app, args, lsEnv, expectedCoreInputHash) {
  const identity = args["sign-identity"];
  assert(!fs.existsSync(join(app, seal)), "expected unsigned raw app");
  const metadata = { sourceRevision: args.revision, executable, signed: !!identity };
  if (lsEnv) {
    plist(app, true);
    const infoPlist = join(app, "Contents/Info.plist");
    assert(
      !fs.readFileSync(infoPlist, "utf8").includes("<key>LSEnvironment</key>"),
      "cached raw.app must not contain LSEnvironment",
    );
    if (Object.keys(lsEnv).length)
      run("/usr/bin/plutil", [
        "-replace",
        "LSEnvironment",
        "-json",
        JSON.stringify(lsEnv),
        infoPlist,
      ]);
    const core = read(join(app, resources, "areal-core/manifest.json"));
    if (expectedCoreInputHash !== undefined) {
      assert(
        typeof expectedCoreInputHash === "string" && /^[a-f0-9]{64}$/.test(expectedCoreInputHash),
        "invalid expected Core inputHash",
      );
      assert(
        core.manifestVersion === 2 && core.coreBuild?.inputHash === expectedCoreInputHash,
        "Core manifest inputHash mismatch",
      );
    }
    // core/server/build.rs compiles AREAL_BUILD_REVISION into bin/areal (surfaced by `areal build-info`).
    // Preserve areal-core/manifest.json's compiled sourceRevision honestly and record cached Core provenance
    // in build-provenance.json when reusing a content-addressed Core across non-Core commits.
    if (core.sourceRevision && core.sourceRevision !== args.revision) {
      assert(
        core.manifestVersion === 2 &&
          typeof core.sourceRevision === "string" &&
          /^[a-f0-9]{7,40}$/.test(core.sourceRevision) &&
          core.coreBuild?.sourceRevision === core.sourceRevision &&
          typeof core.coreBuild?.inputHash === "string" &&
          /^[a-f0-9]{64}$/.test(core.coreBuild.inputHash) &&
          (core.coreBuild.workingTree === "true" || core.coreBuild.workingTree === "false") &&
          (core.coreBuild.workingTree === "true") === core.workingTree,
        "invalid cached Core provenance",
      );
      metadata.coreSourceRevision = core.sourceRevision;
      metadata.coreInputHash = core.coreBuild.inputHash;
    }
    if (!args["skip-browser"])
      metadata.browserRuntimeMode = args["bundle-browser"] ? "bundled" : "external";
  }
  write(join(app, record), { ...metadata, ...inventory(app, metadata.signed) });
  const flags = ["--force", "--timestamp=none", "--options", "runtime", "--sign"];
  if (identity) run("/usr/bin/codesign", [...flags, identity, app]);
  verify(app, args.revision);
}

export async function assemble(args) {
  if (args.build) return fastPack(args, sealApp);
  const out = resolve(args["out-dir"]);
  fs.mkdirSync(out, { recursive: true });
  const stage = fs.mkdtempSync(join(out, ".nsh-"));
  try {
    const name = basename(args["nsh-app"]);
    const app = join(stage, name),
      dest = join(out, name);
    assert(name.endsWith(".app"), "expected .app");
    assert(!fs.lstatSync(dest, { throwIfNoEntry: false }), "output already exists");
    const browser = assembleInputs(args, app);
    const identity = args["sign-identity"];
    if (identity) {
      await signCore(join(app, resources, "areal-core"), identity);
      if (browser) await signBrowser(browser, identity);
    }
    sealApp(app, args);
    fs.renameSync(app, dest);
    return dest;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

async function cli() {
  const options = {};
  const keys =
    "app nsh-app core-dir browser-dir out-dir revision sign-identity expected-exec output cache-dir";
  for (const key of keys.split(" ")) options[key] = { type: "string" };
  options["ls-env"] = { type: "string", multiple: true };
  for (const key of ["build", "verify", "skip-browser", "no-cache", "swarm-v1", "bundle-browser"])
    options[key] = { type: "boolean" };
  const { values: args, positionals } = parseArgs({ options, allowPositionals: true });
  const mode = positionals[0] ?? (args.verify ? "verify" : "assemble");
  assert(positionals.length <= 1, "unexpected arguments");
  if (["build", "fast-pack"].includes(mode)) {
    assert(!args.verify, "invalid mode");
    args.build = true;
    assert(!args["skip-browser"], "build requires a pinned external or bundled browser");
    assert(args["sign-identity"] || process.env.NSH_HELPER_IDENTITY, "expected --sign-identity");
  } else
    assert(mode === "verify" ? !args.build : mode === "assemble" && !args.verify, "invalid mode");
  assert(!(args["bundle-browser"] && args["skip-browser"]), "conflicting browser modes");
  assert.equal(args["expected-exec"] ?? executable, executable, "unexpected executable");
  const app = mode === "verify" ? args.app : await assemble(args);
  const sourceRevision = mode === "verify" ? verify(app, args.revision) : args.revision;
  console.log(JSON.stringify({ mode, app, sourceRevision }));
}

if (import.meta.main)
  cli().catch((error) => {
    console.error(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  });

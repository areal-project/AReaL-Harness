#!/usr/bin/env node
// 离线组装，不签名、不发布。输入为已签名应用的归档，校验仅证明清单与文件一致。
// node scripts/assemble-nsh-release.mjs assemble --version X.Y.Z --base-url https://…/gui-vX.Y.Z|nsh-vX.Y.Z
//   --out-dir DIR --zip FILE [--dmg FILE] [--track dual|nsh] [--arch arm64|x64] [--channel stable|beta]
//   [--release-date ISO8601] [--state-version N]
// verify 或 --verify --out-dir DIR [--track dual|nsh] [--zip FILE] [--dmg FILE]，默认在清单旁查找归档。
// 仅本机夹具可在两种模式显式传 --allow-http-localhost。组装要求目标清单文件尚不存在。
// dual 轨道同时产出并校验 latest-mac.yml + latest.json；nsh 轨道（nsh-v<ver> 或 --track nsh）仅产出并校验 latest.json。
// latest.json 遵循 nsh-updater 的整包 Manifest / Asset。filename、sha512、dmg 和发行元数据
// 供离线对账，Host 的 stateVersion 仍以包内 Core manifest.json 为准。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";

const yamlName = "latest-mac.yml",
  jsonName = "latest.json";
const releases = "https://github.com/areal-project/AReaL-Harness/releases/download";
const targets = { arm64: "macos-aarch64", x64: "macos-x86_64" };
const digest = /^[A-Za-z0-9+/]{86}==$/;
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.([1-9]\d*))?$/;

function checkName(name, ext) {
  const safe = typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
  assert(safe && !name.includes("..") && name.endsWith("." + ext), `unsafe .${ext} filename`);
}

function checkUrl(url, allowLocal) {
  assert(
    typeof url === "string" && /^https?:\/\/[a-z0-9.-]+(:\d+)?(\/[a-zA-Z0-9._~/-]*)?$/.test(url),
    "expected HTTPS asset URL",
  );
  const parsed = new URL(url);
  assert(
    parsed.protocol === "https:" ||
      (allowLocal === true && ["localhost", "127.0.0.1"].includes(parsed.hostname)),
    "HTTP requires explicit localhost opt-in",
  );
  assert(parsed.href === url || parsed.origin === url, "expected canonical asset URL");
}

function checkHeader(version, date) {
  const parts = typeof version === "string" && semver.exec(version);
  assert(parts && parts.slice(1, 4).every((n) => BigInt(n) < 2n ** 64n), "invalid version");
  assert(
    typeof date === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(date) &&
      Number.isFinite(Date.parse(date)) &&
      new Date(date.slice(0, 10)).toISOString().startsWith(date.slice(0, 10)),
    "invalid releaseDate",
  );
}

function checkFile({ url, sha512, size }, ext, allowLocal) {
  checkUrl(url, allowLocal);
  checkName(url.split("/").at(-1), ext);
  assert(
    typeof sha512 === "string" &&
      digest.test(sha512) &&
      Buffer.from(sha512, "base64").toString("base64") === sha512,
    "invalid sha512",
  );
  assert(Number.isSafeInteger(size) && size > 0, "invalid archive size");
}

export function formatLatestMacYaml(info, allowLocal = false) {
  const { version, files, path, sha512, releaseDate } = info;
  checkHeader(version, releaseDate);
  assert(files.length === 1 || files.length === 2, "expected ZIP and optional DMG");
  const rows = [`version: ${version}`, "files:"];
  for (const [i, file] of files.entries()) {
    checkFile(file, i ? "dmg" : "zip", allowLocal);
    rows.push(`  - url: ${file.url}`, `    sha512: ${file.sha512}`, `    size: ${file.size}`);
  }
  assert.equal(path, basename(files[0].url), "ZIP path mismatch");
  assert.equal(sha512, files[0].sha512, "ZIP sha512 mismatch");
  rows.push(`path: ${path}`, `sha512: ${sha512}`, `releaseDate: ${releaseDate}`, "");
  return rows.join("\n");
}

// 只接受 release-assets.mjs 写出的标量和行序，拒绝重复键、别名和多文档。
export function parseLatestMacYaml(text, allowLocal = false) {
  const lines = text.split("\n");
  let i = 0;
  function take(prefix) {
    assert(lines[i]?.startsWith(prefix), `expected ${prefix} at line ${i + 1}`);
    return lines[i++].slice(prefix.length);
  }
  const version = take("version: "),
    files = [];
  assert.equal(take("files:"), "");
  do {
    const url = take("  - url: ");
    files.push({ url, sha512: take("    sha512: "), size: Number(take("    size: ")) });
  } while (files.length < 2 && lines[i]?.startsWith("  - "));
  const path = take("path: ");
  const sha512 = take("sha512: ");
  const info = { version, files, path, sha512, releaseDate: take("releaseDate: ") };
  assert(text === formatLatestMacYaml(info, allowLocal), "noncanonical or trailing YAML");
  return info;
}

function baseUrlTag(url) {
  if (typeof url !== "string") return "";
  try {
    const { pathname } = new URL(url);
    return pathname.replace(/\/$/, "").split("/").filter(Boolean).at(-1) ?? "";
  } catch {
    return "";
  }
}

function isNshBaseUrl(url) {
  return /^nsh-v/.test(baseUrlTag(url));
}

function primaryAssetFromNative(native) {
  assert(native && typeof native === "object" && !Array.isArray(native), "invalid latest.json");
  assert(typeof native.arch === "string" && Object.hasOwn(targets, native.arch), "invalid arch");
  const asset = native.platforms?.[targets[native.arch]];
  assert(
    asset && typeof asset === "object" && typeof asset.url === "string",
    "missing platform asset",
  );
  return asset;
}

function buildNativeManifest(input, track) {
  const { version, releaseDate, baseUrl, stateVersion, zip, dmg, allowLocal } = input;
  checkHeader(version, releaseDate);
  const { arch = "arm64", channel = version.includes("-") ? "beta" : "stable" } = input;
  checkUrl(baseUrl, allowLocal);
  const base = baseUrl.replace(/\/$/, "");
  assert(typeof arch === "string" && Object.hasOwn(targets, arch), "invalid arch");
  assert(channel === "beta" || (channel === "stable" && !version.includes("-")), "bad channel");
  if (stateVersion !== undefined)
    assert(
      Number.isInteger(stateVersion) && stateVersion > 0 && stateVersion <= 0xffffffff,
      "invalid stateVersion",
    );
  function asset({ filename, size, sha256, sha512 }, ext) {
    checkName(filename, ext);
    assert(typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256), "invalid sha256");
    const file = { url: `${base}/${filename}`, sha256, size, filename, sha512 };
    checkFile(file, ext, allowLocal);
    return file;
  }
  const primary = asset(zip, "zip");
  const disk = dmg && asset(dmg, "dmg");
  const pinned = base.startsWith(releases + "/") || base === releases;
  if (track === "nsh") {
    if (pinned) {
      assert(base === `${releases}/nsh-v${version}`, "invalid pinned NSH release tag");
    }
  } else {
    // config.cjs validateUpdate 固定仓库、标签、arm64 ZIP 和 files.length === 1。
    // 通用地址供独立验收，可同时列出 DMG，不代表旧版客户端允许该来源。
    if (pinned) {
      assert(
        (base === `${releases}/gui-v${version}` ||
          base === `${releases}/update-test-v${version}`) &&
          arch === "arm64" &&
          zip.filename === `AReaLHarness-${version}-macos-arm64.zip`,
        "invalid pinned Electron asset",
      );
    }
  }
  const native = {
    id: "org.areal.harness.nsh",
    version,
    platforms: { [targets[arch]]: primary },
    platform: `darwin/${arch}`,
    arch,
    channel,
    releaseDate,
    ...(stateVersion !== undefined && { stateVersion }),
    ...(disk && { dmg: disk }),
  };
  return { native, primary, disk, pinned };
}

export function assembleNshManifest(input) {
  return buildNativeManifest(input, "nsh").native;
}

export function assembleDualManifests(input) {
  const { version, releaseDate, zip } = input;
  const { native, primary, disk, pinned } = buildNativeManifest(input, "dual");
  const assets = disk && !pinned ? [primary, disk] : [primary];
  const files = assets.map(({ url, sha512, size }) => ({ url, sha512, size }));
  const latest = { version, files, path: zip.filename, sha512: zip.sha512, releaseDate };
  return { latest, native };
}

export function verifyDualManifests({ latest, native, zip, dmg, ...expected }) {
  const url = latest.files[0].url;
  const baseUrl = url.slice(0, url.lastIndexOf("/"));
  const rebuilt = assembleDualManifests({ ...native, baseUrl, ...expected, zip, dmg });
  assert.deepEqual(latest, rebuilt.latest, "latest-mac.yml metadata or archive mismatch");
  assert.deepEqual(native, rebuilt.native, "latest.json metadata or archive mismatch");
}

export function verifyNshManifest({ native, zip, dmg, ...expected }) {
  const asset = primaryAssetFromNative(native);
  const baseUrl = asset.url.slice(0, asset.url.lastIndexOf("/"));
  const rebuilt = assembleNshManifest({ ...native, baseUrl, ...expected, zip, dmg });
  assert.deepEqual(native, rebuilt, "latest.json metadata or archive mismatch");
}

async function hashFile(path, ext) {
  assert(path && !path.split("/").includes(".."), `missing or unsafe --${ext} path`);
  const filename = basename(path);
  checkName(filename, ext);
  const stat = fs.lstatSync(path);
  assert(!stat.isSymbolicLink() && stat.isFile() && stat.size > 0, `invalid .${ext} file`);
  const sha256 = createHash("sha256"),
    sha512 = createHash("sha512");
  let size = 0;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
  for await (const chunk of fs.createReadStream(path, { flags })) {
    sha256.update(chunk);
    sha512.update(chunk);
    size += chunk.length;
  }
  assert.equal(size, stat.size, "archive changed during hashing");
  return { filename, size, sha256: sha256.digest("hex"), sha512: sha512.digest("base64") };
}

const json = (native) => JSON.stringify(native, null, 2) + "\n";

function writeManifests(dir, outputs, forbidden = []) {
  fs.mkdirSync(dir, { recursive: true });
  // 同目录并发组装必须串行，避免两个版本的清单交叉换入。
  const staging = join(dir, ".assemble-nsh-release");
  fs.mkdirSync(staging);
  const installed = [];
  try {
    for (const name of forbidden) {
      assert(!fs.lstatSync(join(dir, name), { throwIfNoEntry: false }), `${name} already exists`);
    }
    for (const [name, content] of outputs) {
      const dest = join(dir, name);
      assert(!fs.lstatSync(dest, { throwIfNoEntry: false }), `${name} already exists`);
      fs.writeFileSync(join(staging, name), content, { flag: "wx" });
    }
    for (const [name] of outputs) {
      const dest = join(dir, name);
      fs.renameSync(join(staging, name), dest);
      installed.push(dest);
    }
  } catch (error) {
    for (const path of installed) fs.rmSync(path, { force: true });
    throw error;
  } finally {
    fs.rmSync(staging, { recursive: true });
  }
}

async function main() {
  const fields = ["version", "arch", "channel", "base-url", "release-date", "state-version"];
  const options = { verify: { type: "boolean" }, "allow-http-localhost": { type: "boolean" } };
  for (const key of ["zip", "dmg", "out-dir", "track", ...fields])
    options[key] = { type: "string" };
  const { values: args, positionals } = parseArgs({ options, allowPositionals: true });
  const mode = positionals[0] ?? (args.verify ? "verify" : "assemble");
  assert(
    positionals.length <= 1 && (mode === "verify" || (mode === "assemble" && !args.verify)),
    "expected assemble or verify",
  );
  const dir = args["out-dir"];
  assert(dir, "missing --out-dir");
  if (args.track !== undefined)
    assert(args.track === "dual" || args.track === "nsh", "invalid track");
  const allowLocal = args["allow-http-localhost"] ?? false;
  const metadata = { allowLocal };
  for (const key of fields) {
    const field = key.replace(/-(.)/, (_, c) => c.toUpperCase());
    if (args[key] === undefined) continue;
    if (key === "state-version") assert(/^[1-9]\d*$/.test(args[key]), "invalid stateVersion");
    metadata[field] = key === "state-version" ? Number(args[key]) : args[key];
  }
  let latest, native, track;
  if (mode === "verify") {
    const raw = fs.readFileSync(join(dir, jsonName), "utf8");
    native = JSON.parse(raw);
    assert(
      native && typeof native === "object" && !Array.isArray(native) && json(native) === raw,
      "noncanonical or duplicate JSON keys",
    );
    const nativeUrl =
      typeof native.arch === "string" && Object.hasOwn(targets, native.arch)
        ? native.platforms?.[targets[native.arch]]?.url
        : undefined;
    const nativeBaseUrl =
      typeof nativeUrl === "string" ? nativeUrl.slice(0, nativeUrl.lastIndexOf("/")) : undefined;
    track = args.track ?? (isNshBaseUrl(metadata.baseUrl ?? nativeBaseUrl) ? "nsh" : "dual");
    if (track === "nsh") {
      assert(
        !fs.lstatSync(join(dir, yamlName), { throwIfNoEntry: false }),
        "unexpected latest-mac.yml on nsh track",
      );
      const asset = primaryAssetFromNative(native);
      checkName(asset.filename, "zip");
      args.zip ??= join(dir, asset.filename);
    } else {
      latest = parseLatestMacYaml(fs.readFileSync(join(dir, yamlName), "utf8"), allowLocal);
      args.zip ??= join(dir, latest.path);
    }
    if (native.dmg) {
      checkName(native.dmg.filename, "dmg");
      args.dmg ??= join(dirname(args.zip), native.dmg.filename);
    }
  } else {
    track = args.track ?? (isNshBaseUrl(metadata.baseUrl) ? "nsh" : "dual");
  }
  const zip = await hashFile(args.zip, "zip");
  const dmg = args.dmg !== undefined ? await hashFile(args.dmg, "dmg") : undefined;
  if (mode === "verify") {
    if (track === "nsh") verifyNshManifest({ native, zip, dmg, ...metadata });
    else verifyDualManifests({ latest, native, zip, dmg, ...metadata });
  } else {
    metadata.releaseDate ??= new Date().toISOString();
    if (track === "nsh") {
      const assembled = assembleNshManifest({ ...metadata, zip, dmg });
      writeManifests(dir, [[jsonName, json(assembled)]], [yamlName]);
    } else {
      const assembled = assembleDualManifests({ ...metadata, zip, dmg });
      const yaml = formatLatestMacYaml(assembled.latest, allowLocal);
      writeManifests(dir, [
        [yamlName, yaml],
        [jsonName, json(assembled.native)],
      ]);
    }
  }
  console.log(
    JSON.stringify({ mode, manifests: track === "nsh" ? [jsonName] : [yamlName, jsonName] }),
  );
}

if (import.meta.main)
  main().catch((error) => {
    console.error(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  });

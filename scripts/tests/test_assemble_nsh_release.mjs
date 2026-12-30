import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import gui from "../../clients/gui/app/src/update/config.cjs";
import {
  assembleDualManifests,
  assembleNshManifest,
  formatLatestMacYaml,
  parseLatestMacYaml,
  verifyDualManifests,
  verifyNshManifest,
} from "../assemble-nsh-release.mjs";

const script = fileURLToPath(new URL("../assemble-nsh-release.mjs", import.meta.url));
const version = "0.1.41", releaseDate = "2026-12-01T08:09:10.123Z";
const baseUrl = `${gui.githubReleaseUrl}/gui-v${version}`;
const filename = `AReaLHarness-${version}-macos-arm64.zip`;
function asset(filename, bytes) {
  return { filename, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
    sha512: createHash("sha512").update(bytes).digest("base64") };
}
const zip = asset(filename, "zip"), dmg = asset("app.dmg", "disk");
const input = { version, releaseDate, baseUrl, zip, dmg, stateVersion: 41 };

test("production feed passes the Electron consumer with one ZIP, NSH selects the same bytes", () => {
  const { latest, native } = assembleDualManifests(input);
  const url = `${baseUrl}/${filename}`;
  const yaml = `version: ${version}
files:
  - url: ${url}
    sha512: ${zip.sha512}
    size: 3
path: ${filename}
sha512: ${zip.sha512}
releaseDate: ${releaseDate}
`;
  assert.equal(formatLatestMacYaml(latest), yaml);
  assert.deepEqual(parseLatestMacYaml(yaml), latest);
  gui.validateUpdate(latest, gui.githubFeedUrl, { engine: "electron" });
  const { id } = JSON.parse(readFileSync(new URL("../../clients/nsh/nsh.json", import.meta.url)));
  assert.deepEqual(native, {
    id, version, releaseDate, channel: "stable", stateVersion: 41, platform: "darwin/arm64", arch: "arm64",
    platforms: { "macos-aarch64": { ...zip, url } }, dmg: { ...dmg, url: `${baseUrl}/app.dmg` },
  });
  verifyDualManifests({ latest, native, zip, dmg });
  assert.throws(() => verifyDualManifests({ latest, native, zip, dmg: asset("app.dmg", "risk") }));
});

test("reject invalid channel, platform, tag, date and state reader metadata", () => {
  for (const invalid of [
    { channel: "nightly" }, { version: "1.0.0-beta.2", channel: "stable", baseUrl: "https://example.org" },
    { baseUrl: `${gui.githubReleaseUrl}/gui-v1.0.0` }, { arch: "x64" },
    { arch: ["arm64"], baseUrl: "https://example.org" }, { arch: "amd64" },
    { releaseDate: "2026-02-30T11:22:33Z" }, { stateVersion: 2 ** 32 }, { stateVersion: 1.5 },
  ]) assert.throws(() => assembleDualManifests({ ...input, ...invalid }), JSON.stringify(invalid));
});

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "assemble-nsh-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "out"));
  const write = (name, data) => writeFileSync(join(cwd, name), data);
  const read = name => readFileSync(join(cwd, "out", name), "utf8");
  write(filename, "zip");
  write("app.dmg", "disk");
  const run = (ok, ...args) => {
    const p = spawnSync(process.execPath, [script, ...args, "--out-dir", "out"], { cwd, encoding: "utf8" });
    assert.equal(p.status, ok ? 0 : 1, p.stderr);
    if (!ok) assert.ok(JSON.parse(p.stderr).error);
  };
  const assemble = (ok, v = version, path = filename, base = baseUrl, ...extra) =>
    run(ok, "assemble", "--version", v, "--zip", path, "--base-url", base, "--release-date", releaseDate, ...extra);
  return { cwd, read, write, run, assemble };
}

test("CLI beta x64 ZIP and DMG, verify with explicit and inferred paths", t => {
  const { assemble, run, read, write } = fixture(t);
  const bytes = Buffer.alloc(200000, 42);
  write("app.zip", bytes);
  assemble(true, "1.2.3-beta.2", "app.zip", "https://example.org/", "--arch", "x64", "--dmg", "app.dmg");
  const native = JSON.parse(read("latest.json"));
  const info = parseLatestMacYaml(read("latest-mac.yml"));
  assert.equal(native.channel, "beta");
  assert.equal(native.arch, "x64");
  assert.deepEqual(native.platforms["macos-x86_64"], { ...asset("app.zip", bytes), url: "https://example.org/app.zip" });
  assert.deepEqual(info.files[1], { url: "https://example.org/app.dmg", size: dmg.size, sha512: dmg.sha512 });
  run(true, "verify", "--zip", "app.zip", "--dmg", "app.dmg");
  write("out/app.zip", bytes);
  write("out/app.dmg", "disk");
  run(true, "--verify");
  write("out/app.dmg", "risk");
  run(false, "--verify");
});

test("localhost needs explicit consent on both paths, and cannot redirect off loopback", t => {
  const { run } = fixture(t);
  const args = ["--version", version, "--zip", filename, "--base-url"];
  run(false, ...args, "http://localhost:8143");
  for (const host of ["localhost.evil", "localhost@evil", "127.0.0.1.evil", "example.org"])
    run(false, ...args, `http://${host}`, "--allow-http-localhost");
  run(true, ...args, "http://localhost:8143", "--allow-http-localhost");
  run(false, "verify", "--zip", filename);
  run(true, "verify", "--zip", filename, "--allow-http-localhost");
});

test("check pinned expectations and preserve an existing pair on reassembly", t => {
  const { assemble, run, read, cwd } = fixture(t);
  assemble(true, version, filename, baseUrl, "--state-version", "41", "--dmg", "app.dmg");
  const bytes = read("latest.json");
  assemble(false);
  assert.equal(read("latest.json"), bytes);
  assert.deepEqual(readdirSync(join(cwd, "out")).sort(), ["latest-mac.yml", "latest.json"]);
  run(true, "--verify", "--zip", filename, "--state-version", "41");
  run(false, "--verify", "--zip", filename, "--state-version", "42");
  run(false, "--verify", "--zip", filename, "--base-url", "https://example.org");
});

for (const [name, mutate] of Object.entries({
  corruption: ({ write }) => write(filename, "zIp"),
  missing: ({ cwd }) => rmSync(join(cwd, filename)),
  sha512: f => f.write("out/latest-mac.yml", f.read("latest-mac.yml").replaceAll(zip.sha512, dmg.sha512)),
  sha256: f => f.write("out/latest.json", f.read("latest.json").replace(zip.sha256, dmg.sha256)),
  version: f => f.write("out/latest-mac.yml", f.read("latest-mac.yml").replace(version, "0.1.42")),
  releaseDate: f => f.write("out/latest.json", f.read("latest.json").replace("2026-", "2025-")),
  size: f => f.write("out/latest-mac.yml", f.read("latest-mac.yml").replace("size: 3", "size: 4")),
  path: f => f.write("out/latest-mac.yml", f.read("latest-mac.yml").replace(`path: ${filename}`, "path: evil.zip")),
  injection: f => f.write("out/latest-mac.yml", f.read("latest-mac.yml") + "path: evil.zip\n"),
  duplicate: f => f.write("out/latest.json", f.read("latest.json").replace("{", '{"version":"0.1.40",')),
  symlink: ({ cwd, write }) => {
    write("source.zip", "zip");
    rmSync(join(cwd, filename));
    symlinkSync("source.zip", join(cwd, filename));
  },
  garbage: f => f.write("out/latest.json", f.read("latest.json") + "!"),
})) {
  test(`verification rejects ${name}`, t => {
    const f = fixture(t);
    f.assemble(true);
    f.run(true, "verify", "--zip", filename);
    mutate(f);
    f.run(false, "--verify", "--zip", filename);
  });
}

test("invalid metadata and filesystem inputs leave no partial output", t => {
  const { cwd, assemble, write, run } = fixture(t);
  for (const v of ["01.1.1", "1.0.0-beta.0", "0.1.41\npath: evil", "1.2.3\n"]) assemble(false, v);
  for (const url of ["http://example.org", "https://user@host", "https://host/\npath: evil", "https://host/#x"])
    assemble(false, version, filename, url);
  for (const path of ["a b.zip", "a..b.zip", "a\\b.zip", "a'.zip", "bad.dmg"]) {
    write(path, "zip");
    assemble(false, version, path, "https://example.org");
  }
  symlinkSync(filename, join(cwd, "link.zip"));
  mkdirSync(join(cwd, "dir.zip"));
  write("empty.zip", "");
  for (const path of ["out/../" + filename, "../evil.zip", "none.zip", "link.zip", "dir.zip", "empty.zip"])
    assemble(false, version, path, "https://example.org");
  assemble(false, version, filename, baseUrl, "--state-version", "0");
  assemble(false, version, filename, baseUrl, "--dmg", "missing.dmg");
  run(false, "--version", version, "--base-url", baseUrl);
  run(false, "--version", version, "--zip", filename);
  run(false, "--zip", filename, "--base-url", baseUrl);
  assert.deepEqual(readdirSync(join(cwd, "out")), []);
  mkdirSync(join(cwd, "out/latest.json"));
  assemble(false);
  assert.deepEqual(readdirSync(join(cwd, "out")), ["latest.json"]);
});

test("standalone nsh-v0.2.0 track emits and verifies latest.json only (no latest-mac.yml)", t => {
  const { cwd, read, write } = fixture(t);
  const nshVer = "0.2.0";
  const nshBase = `${gui.githubReleaseUrl}/nsh-v${nshVer}`;
  const nshZipName = `AReaLHarness-${nshVer}-macos-arm64.zip`;
  const nshDmgName = `AReaLHarness-${nshVer}-macos-arm64.dmg`;
  write(nshZipName, "nsh-zip-payload");
  write(nshDmgName, "nsh-dmg-payload");

  const exec = (...args) =>
    spawnSync(process.execPath, [script, ...args, "--out-dir", "out"], { cwd, encoding: "utf8" });

  // Auto-detect standalone nsh track from nsh-v<semver> base URL.
  const assembled = exec(
    "assemble",
    "--version",
    nshVer,
    "--zip",
    nshZipName,
    "--dmg",
    nshDmgName,
    "--base-url",
    nshBase,
    "--release-date",
    releaseDate,
    "--state-version",
    "42",
  );
  assert.equal(assembled.status, 0, assembled.stderr);
  assert.deepEqual(JSON.parse(assembled.stdout), { mode: "assemble", manifests: ["latest.json"] });
  assert.deepEqual(readdirSync(join(cwd, "out")), ["latest.json"]);

  const native = JSON.parse(read("latest.json"));
  const { id } = JSON.parse(readFileSync(new URL("../../clients/nsh/nsh.json", import.meta.url)));
  const expectedZip = asset(nshZipName, "nsh-zip-payload");
  const expectedDmg = asset(nshDmgName, "nsh-dmg-payload");
  assert.deepEqual(native, {
    id,
    version: nshVer,
    platforms: { "macos-aarch64": { ...expectedZip, url: `${nshBase}/${nshZipName}` } },
    platform: "darwin/arm64",
    arch: "arm64",
    channel: "stable",
    releaseDate,
    stateVersion: 42,
    dmg: { ...expectedDmg, url: `${nshBase}/${nshDmgName}` },
  });
  verifyNshManifest({ native, zip: expectedZip, dmg: expectedDmg });

  // Verify passes with explicit --base-url nsh-v... or explicit --track nsh (both explicit and inferred archive paths).
  const verifiedExplicit = exec(
    "verify",
    "--zip",
    nshZipName,
    "--dmg",
    nshDmgName,
    "--version",
    nshVer,
    "--base-url",
    nshBase,
    "--state-version",
    "42",
  );
  assert.equal(verifiedExplicit.status, 0, verifiedExplicit.stderr);
  assert.deepEqual(JSON.parse(verifiedExplicit.stdout), { mode: "verify", manifests: ["latest.json"] });

  write(`out/${nshZipName}`, "nsh-zip-payload");
  write(`out/${nshDmgName}`, "nsh-dmg-payload");
  const verifiedInferred = exec("--verify", "--track", "nsh");
  assert.equal(verifiedInferred.status, 0, verifiedInferred.stderr);
  assert.deepEqual(JSON.parse(verifiedInferred.stdout), { mode: "verify", manifests: ["latest.json"] });

  // Verify MUST NOT infer weaker nsh track from untrusted latest.json when neither --track nsh nor --base-url nsh-v... is passed.
  assert.equal(exec("verify").status, 1);
  assert.equal(exec("verify", "--zip", nshZipName, "--dmg", nshDmgName).status, 1);

  // Verify rejects mismatched version, tag, or unexpected latest-mac.yml.
  assert.equal(exec("verify", "--track", "nsh", "--version", "0.2.1").status, 1);
  assert.equal(exec("verify", "--base-url", `${gui.githubReleaseUrl}/nsh-v0.2.1`).status, 1);
  assert.equal(exec("verify", "--base-url", `${gui.githubReleaseUrl}/gui-v${nshVer}`).status, 1);
  assert.equal(exec("verify", "--track", "nsh", "--base-url", `${gui.githubReleaseUrl}/gui-v${nshVer}`).status, 1);
  write("out/latest-mac.yml", "stale");
  assert.equal(exec("verify", "--base-url", nshBase).status, 1);
  assert.equal(exec("verify", "--track", "nsh").status, 1);
});

test("standalone nsh track rejects version/tag mismatch, pinned filename mismatch, and cross-track combinations", t => {
  const { cwd, write, run } = fixture(t);
  const nshZip = "AReaLHarness-0.2.0-macos-arm64.zip";
  const wrongVerZip = "AReaLHarness-0.1.41-macos-arm64.zip";
  const wrongArchZip = "AReaLHarness-0.2.0-macos-x64.zip";
  const wrongDmg = "AReaLHarness-0.1.41-macos-arm64.dmg";
  write(nshZip, "nsh-zip");
  write(wrongVerZip, "nsh-zip");
  write(wrongArchZip, "nsh-zip");
  write(wrongDmg, "nsh-dmg");
  const nshBase = `${gui.githubReleaseUrl}/nsh-v0.2.0`;
  const guiBase = `${gui.githubReleaseUrl}/gui-v0.2.0`;

  // Mismatched version vs tag (auto-detected and explicit --track nsh).
  run(false, "assemble", "--version", "0.2.1", "--zip", nshZip, "--base-url", nshBase, "--release-date", releaseDate);
  run(false, "assemble", "--track", "nsh", "--version", "0.2.1", "--zip", nshZip, "--base-url", nshBase, "--release-date", releaseDate);
  // Pinned production nsh-v<ver> rejects mismatched ZIP or DMG filenames.
  run(false, "assemble", "--version", "0.2.0", "--zip", wrongVerZip, "--base-url", nshBase, "--release-date", releaseDate);
  run(false, "assemble", "--version", "0.2.0", "--zip", wrongArchZip, "--base-url", nshBase, "--release-date", releaseDate);
  run(false, "assemble", "--version", "0.2.0", "--zip", nshZip, "--dmg", "app.dmg", "--base-url", nshBase, "--release-date", releaseDate);
  run(false, "assemble", "--version", "0.2.0", "--zip", nshZip, "--dmg", wrongDmg, "--base-url", nshBase, "--release-date", releaseDate);
  // Cross-track tag rejection and invalid --track rejection.
  run(false, "assemble", "--track", "nsh", "--version", "0.2.0", "--zip", nshZip, "--base-url", guiBase, "--release-date", releaseDate);
  run(false, "assemble", "--track", "dual", "--version", "0.2.0", "--zip", nshZip, "--base-url", nshBase, "--release-date", releaseDate);
  run(false, "assemble", "--track", "invalid", "--version", "0.2.0", "--zip", nshZip, "--base-url", nshBase, "--release-date", releaseDate);
  assert.deepEqual(readdirSync(join(cwd, "out")), []);

  // API-level unit check for beta x64 and mismatched pinned tag/filename.
  const betaZip = asset("AReaLHarness-0.2.0-beta.1-macos-x64.zip", "beta-zip");
  const betaManifest = assembleNshManifest({
    version: "0.2.0-beta.1",
    arch: "x64",
    releaseDate,
    baseUrl: `${gui.githubReleaseUrl}/nsh-v0.2.0-beta.1`,
    zip: betaZip,
  });
  assert.equal(betaManifest.channel, "beta");
  assert.equal(betaManifest.platform, "darwin/x64");
  verifyNshManifest({ native: betaManifest, zip: betaZip });
  assert.throws(() =>
    assembleNshManifest({
      version: "0.2.1",
      releaseDate,
      baseUrl: nshBase,
      zip: asset(nshZip, "nsh-zip"),
    }),
  );
  assert.throws(() =>
    assembleNshManifest({
      version: "0.2.0",
      releaseDate,
      baseUrl: nshBase,
      zip: asset(wrongVerZip, "nsh-zip"),
    }),
  );
  assert.throws(() =>
    assembleNshManifest({
      version: "0.2.0",
      releaseDate,
      baseUrl: nshBase,
      zip: asset(nshZip, "nsh-zip"),
      dmg: asset("app.dmg", "nsh-dmg"),
    }),
  );
});

test("standalone nsh verify rejects swapped/corrupted ZIP or DMG bytes and malformed manifests", t => {
  const nshVer = "0.2.0";
  const nshBase = `${gui.githubReleaseUrl}/nsh-v${nshVer}`;
  const nshZipName = `AReaLHarness-${nshVer}-macos-arm64.zip`;
  const nshDmgName = `AReaLHarness-${nshVer}-macos-arm64.dmg`;
  const zipData = "real-nsh-zip-bytes";
  const dmgData = "real-nsh-dmg-bytes";
  const zipAsset = asset(nshZipName, zipData);
  const dmgAsset = asset(nshDmgName, dmgData);

  for (const [name, mutate] of Object.entries({
    swappedZipWithDmgBytes: ({ write }) => write(nshZipName, dmgData),
    corruptedZipByte: ({ write }) => write(nshZipName, "Real-nsh-zip-bytes"),
    swappedDmgWithZipBytes: ({ write }) => write(nshDmgName, zipData),
    corruptedDmgByte: ({ write }) => write(nshDmgName, "Real-nsh-dmg-bytes"),
    missingLatestJson: ({ cwd }) => rmSync(join(cwd, "out/latest.json")),
    malformedJson: f => f.write("out/latest.json", "{not-json"),
    duplicateJsonKey: f => f.write("out/latest.json", f.read("latest.json").replace("{", '{"version":"0.1.9",')),
    tamperedSha512: f => f.write("out/latest.json", f.read("latest.json").replace(zipAsset.sha512, dmgAsset.sha512)),
    tamperedVersion: f => f.write("out/latest.json", f.read("latest.json").replace(`"version": "${nshVer}"`, '"version": "0.2.1"')),
    tamperedUrlTag: f => f.write("out/latest.json", f.read("latest.json").replaceAll(`nsh-v${nshVer}`, `gui-v${nshVer}`)),
    symlinkZip: ({ cwd, write }) => {
      write("real.zip", zipData);
      rmSync(join(cwd, nshZipName));
      symlinkSync("real.zip", join(cwd, nshZipName));
    },
  })) {
    const f = fixture(t);
    f.write(nshZipName, zipData);
    f.write(nshDmgName, dmgData);
    f.run(
      true,
      "assemble",
      "--version",
      nshVer,
      "--zip",
      nshZipName,
      "--dmg",
      nshDmgName,
      "--base-url",
      nshBase,
      "--release-date",
      releaseDate,
    );
    f.run(true, "verify", "--track", "nsh", "--zip", nshZipName, "--dmg", nshDmgName);
    mutate(f);
    f.run(false, "verify", "--track", "nsh", "--zip", nshZipName, "--dmg", nshDmgName);
  }
});

test("gui-v0.1.45 dual track non-regression and anti-downgrade when latest-mac.yml is removed", t => {
  const { cwd, read, write, run } = fixture(t);
  const guiVer = "0.1.45";
  const guiBase = `${gui.githubReleaseUrl}/gui-v${guiVer}`;
  const guiZipName = `AReaLHarness-${guiVer}-macos-arm64.zip`;
  write(guiZipName, "gui-zip-0145");
  write("app.dmg", "gui-dmg-0145");

  const assembled = spawnSync(
    process.execPath,
    [
      script,
      "assemble",
      "--version",
      guiVer,
      "--zip",
      guiZipName,
      "--dmg",
      "app.dmg",
      "--base-url",
      guiBase,
      "--release-date",
      releaseDate,
      "--out-dir",
      "out",
    ],
    { cwd, encoding: "utf8" },
  );
  assert.equal(assembled.status, 0, assembled.stderr);
  assert.deepEqual(JSON.parse(assembled.stdout), {
    mode: "assemble",
    manifests: ["latest-mac.yml", "latest.json"],
  });
  assert.deepEqual(readdirSync(join(cwd, "out")).sort(), ["latest-mac.yml", "latest.json"]);

  const parsedYaml = parseLatestMacYaml(read("latest-mac.yml"));
  gui.validateUpdate(parsedYaml, gui.githubFeedUrl, { engine: "electron" });
  run(true, "verify", "--zip", guiZipName, "--dmg", "app.dmg");

  // Deleting latest-mac.yml from a dual release MUST NOT silently downgrade to nsh-only verify,
  // even if an attacker also rewrites out/latest.json's URLs to .../nsh-v<ver>.
  rmSync(join(cwd, "out/latest-mac.yml"));
  run(false, "verify", "--zip", guiZipName, "--dmg", "app.dmg");
  const rewritten = read("latest.json").replaceAll(`/gui-v${guiVer}/`, `/nsh-v${guiVer}/`);
  write("out/latest.json", rewritten);
  run(false, "verify", "--zip", guiZipName, "--dmg", "app.dmg");
  run(false, "verify", "--track", "dual", "--zip", guiZipName, "--dmg", "app.dmg");
});

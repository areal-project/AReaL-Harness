import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import gui from "../../clients/gui/app/src/update/config.cjs";
import { assembleDualManifests, formatLatestMacYaml, parseLatestMacYaml, verifyDualManifests } from "../assemble-nsh-release.mjs";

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

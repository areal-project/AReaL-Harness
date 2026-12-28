import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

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
  put("gui/index.html");
  put("gui/bundle-analysis.json");
  const run = (error, ...args) => {
    const result = spawnSync(process.execPath, [join(root, script), ...args], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(result.status, error ? 1 : 0, result.stderr);
    if (error) assert.match(JSON.parse(result.stderr).error, error);
  };
  const inputs = ["--nsh-app", raw, "--core-dir", "core", "--gui-dir", "gui"];
  const output = ["--revision", revision, "--out-dir", "out"];
  const assemble = (error, ...args) =>
    run(error, "assemble", ...inputs, ...output, ...(args.length ? args : ["--skip-browser"]));
  return { cwd, raw, app, put, assemble, verify: (error) => run(error, "--verify", "--app", app) };
}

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
  assert(!fs.existsSync(join(app, resources, "areal-gui/bundle-analysis.json")));
  assert(fs.lstatSync(join(app, resources, "areal-browser/link-base.link")).isSymbolicLink());
  const files = fs
    .readdirSync(app, { recursive: true })
    .filter((p) => p !== name && fs.lstatSync(join(app, p)).isFile());
  assert.deepEqual(info.files, Object.fromEntries(files.map((p) => [p, sha(join(app, p))])));
  assert.ok(info.sha256);
  const gui = "areal-gui/index.html";
  for (const key of [gui, "areal-core/bin/areal"])
    assert.equal(info.sha256[key], info.files[join(resources, key)]);
  const hashes = info.sha256;
  const tampered = { ...hashes, [gui]: "bad" };
  for (const sha256 of [undefined, {}, [], tampered, { ...hashes, extra: "bad" }]) {
    fs.writeFileSync(join(app, name), JSON.stringify({ ...info, sha256 }));
    verify(/sha256/);
  }
});

for (const file of [
  "core/bin/areal",
  "raw/Contents/Resources/nsh/bundle.nshc",
  "gui/index.html",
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
  fs.symlinkSync("../core", join(cwd, "gui/escape"));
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

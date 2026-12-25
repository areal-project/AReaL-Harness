const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtemp, readFile, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { createServer } = require("node:net");
const { buildRelayResources } = require("./relay-resources.mts");

test("portable Relay bundle runs with its own dependency and only exports Remote assets", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "areal-relay-bundle-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bundleDir = join(home, "bundle");
  const result = await buildRelayResources({
    source: resolve(__dirname, "../../../services/remote-relay"),
    site: resolve(__dirname, "../renderer/dist"),
    destination: bundleDir,
  });
  const manifest = JSON.parse(await readFile(join(bundleDir, "bundle.json"), "utf8"));
  assert.equal(manifest.version, result.version);
  assert.match(result.version, /^[a-f0-9]{64}$/);
  assert.ok(manifest.files.some((f) => f.path === "node_modules/ws/lib/websocket.js"));
  assert.ok(manifest.files.some((f) => f.path === "deploy/managed-install.sh"));
  execFileSync("bash", ["-n", join(bundleDir, "deploy/managed-install.sh")]);
  assert.ok(manifest.files.some((f) => f.path === "deploy/licenses/CINDY-LICENSE"));
  assert.ok(!manifest.files.some((f) => f.path === "assets/index.html"));
  const [{ serve }, { openStore }, { readConfig }] = await Promise.all(
    ["server", "store", "config"].map(
      (name) => import(pathToFileURL(join(bundleDir, "src", `${name}.mjs`)).href),
    ),
  );
  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const publicOrigin = `http://127.0.0.1:${port}`;
  const configPath = join(home, "relay.json");
  await writeFile(
    configPath,
    JSON.stringify({
      publicOrigin,
      listen: `127.0.0.1:${port}`,
      development: true,
      allowedClientOrigins: [publicOrigin],
      assetsDir: join(bundleDir, "assets"),
      dataDir: join(home, "data"),
    }),
  );
  const config = readConfig(configPath);
  const store = openStore(config);
  t.after(() => store.close());
  const service = await serve(config, store);
  t.after(() => service.close());
  const health = await fetch(`${publicOrigin}/healthz`);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(`${publicOrigin}/`)).status, 200);
  assert.equal((await fetch(`${publicOrigin}/index.html`)).status, 404);
  assert.equal((await fetch(`${publicOrigin}/../package.json`)).status, 404);
  const code = store.enrollment().code;
  const enrolled = await fetch(`${publicOrigin}/enroll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
  assert.equal(enrolled.status, 201);
  assert.match((await enrolled.json()).room, /^[a-f0-9]{64}$/);
});

test("standalone Relay rejects a different Node version before reading config", () => {
  const cli = resolve(__dirname, "../../../services/remote-relay/src/cli.mjs");
  const result = require("node:child_process").spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'Object.defineProperty(process.versions, "node", { value: "0.0.0" }); await import(process.argv[1]);',
      pathToFileURL(cli).href,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /NODE_VERSION_REQUIRED_24_22_1/);
});

test("managed upgrade verifies a staged Node before publishing it alongside the old runtime", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "relay-upgrade-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const installer = await readFile(
    resolve(__dirname, "../../../services/remote-relay/deploy/managed-install.sh"),
    "utf8",
  );
  // 仅运行暂存函数，不执行安装入口、提权或访问系统目录。
  const prepare = installer.match(/^prepare_node\(\) \{[^]*?^\}/m)?.[0];
  assert.ok(prepare);
  const probe = `
    set -eu
    base=$PWD stage=$PWD/stage arch=x64 sha=fixture
    mkdir -p node/bin stage
    printf '#!/bin/sh\\necho v20.0.0\\n' > node/bin/node
    chmod +x node/bin/node
    curl() { touch "$stage/node.tar.gz"; }
    sha256sum() { cat >/dev/null; test "$1" = -c && test "$digest" = valid; }
    tar() {
      mkdir -p "$stage/node/bin"
      printf '#!/bin/sh\\necho %s\\n' "$candidate" > "$stage/node/bin/node"
      chmod +x "$stage/node/bin/node"
    }
    mv() { test "$1" = -T && command mv "$2" "$3"; }
    ${prepare}
    prepare_node
    "$node" --version
  `;
  const run = (digest, candidate) =>
    execFileSync("bash", ["-c", probe], {
      cwd: home,
      env: { ...process.env, digest, candidate },
      encoding: "utf8",
    });
  assert.throws(() => run("invalid", "v24.22.1"));
  assert.throws(() => run("valid", "v20.0.0"), { status: 68 });
  await rm(join(home, "stage"), { recursive: true });
  assert.equal(run("valid", "v24.22.1").trim(), "v24.22.1");
  assert.equal(execFileSync(join(home, "node/bin/node"), { encoding: "utf8" }).trim(), "v20.0.0");
});

// 用损坏的槽元数据触发确定性错误，永远不生成可送入钥匙串的 entryId。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { readFixtureHost } from "../clients/gui/scripts/application-cleanup.mjs";
import { trackedMkdtemp } from "../clients/gui/scripts/support/host-cleanup.cjs";
import { connect } from "./core-ws-client.mjs";

const exec = promisify(execFile);
const root = await realpath(await trackedMkdtemp("/tmp/ah-credential-"));
const home = join(root, "home");
const cwd = join(root, "project");
const config = join(home, "config.toml");
const binary = resolve(process.env.AREAL_TEST_BIN_DIR ?? "target/debug", "areal");
const env = {
  PATH: process.env.PATH,
  HOME: root,
  AREAL_HARNESS_HOME: home,
  AREAL_HARNESS_SERVICE_HOME: home,
  AREAL_CORE_HOME: join(root, "core"),
  AREAL_GUI_USER_DATA: join(root, "gui"),
  OTEL_SDK_DISABLED: "true",
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
};
const run = (args, extra = {}) => {
  const result = exec(binary, args, { cwd, env: { ...env, ...extra }, timeout: 60000 });
  result.child.stdin.end();
  return result;
};
const requests = [];
async function checkReadyReuse() {
  const workspace = join(root, "shared");
  await mkdir(workspace);
  const args = ["service", "ensure", "--json", "--workspace", workspace];
  const original = { AREAL_CREDENTIAL_b: "synthetic-shared" };
  const ensure = async (extra) => JSON.parse((await run(args, extra)).stdout);
  const available = async (service) => {
    const client = await connect(service.endpoint, service.authFile);
    try {
      const models = (await client.call("areal/model/list", {})).data;
      return models.find((row) => row.providerId === "b" && row.modelId === "alpha").available;
    } finally {
      await client.close();
    }
  };
  const first = await ensure(original);
  assert.equal(await available(first), true);
  for (const value of ["synthetic-different", ""]) {
    await assert.rejects(run(args, { AREAL_CREDENTIAL_b: value }), (error) => {
      assert.match(error.stderr, /credential override changed/);
      assert.doesNotMatch(error.stderr, /synthetic-/);
      return true;
    });
    assert.equal((await ensure(original)).generation, first.generation);
  }
  await run(["service", "stop", "--json", "--instance", first.serviceId, "--cancel"]);
  const next = await ensure({});
  assert.equal(next.serviceId, first.serviceId);
  assert.notEqual(next.generation, first.generation);
  assert.equal(await available(next), false);
}
const model = createServer(async (req, res) => {
  for await (const _ of req) {
    /* 消费请求体 */
  }
  requests.push(req.headers.authorization === "Bearer synthetic-a");
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(
    'data: {"choices":[{"index":0,"delta":{"content":"accepted"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  );
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
const provider = (id) => `[model.providers.${id}]
name="${id}"
endpoint="http://127.0.0.1:${model.address().port}/v1/chat/completions"
protocol="chat-completions"
api_key_env="AREAL_CREDENTIAL_${id}"
models=[{id="alpha"}]
`;
const base =
  'schema_version=1\n[model]\ncatalog_version=1\nmax_retries=0\nprovider="b"\nname="alpha"\n';
const checkFailure = async (pattern, extra = {}, args = []) => {
  await assert.rejects(run(["exec", "--no-session-name", ...args, "probe"], extra), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, pattern);
    assert.doesNotMatch(error.stderr, /Core is shutting down|"code":|synthetic-a/);
    return true;
  });
};
try {
  await mkdir(cwd);
  await mkdir(home, { mode: 0o700 });
  const sourceId = randomUUID();
  const requestId = randomUUID();
  const dir = join(home, "host/imports", requestId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(dir, "record.json"),
    JSON.stringify({
      requestId,
      sourceId,
      phase: "registered",
      manifestDigest: "",
      source: {
        profile: join(root, "profile"),
        coreHome: join(root, "gui-core"),
        legacyServiceHome: join(root, "legacy"),
      },
      bindings: [],
      originals: [],
      secrets: [],
      vaultReceipts: [],
      fences: [],
      blockers: [],
    }),
    { mode: 0o600 },
  );
  await writeFile(config, base + provider("b"));
  await checkFailure(/AREAL_CREDENTIAL_b .*missing.*Export .*--model/);
  const live = JSON.parse((await run(["host", "status", "--json"])).stdout);
  const bound = { AREAL_CREDENTIAL_b: "synthetic-b" };
  const catalog = JSON.parse((await run(["models", "--json"], bound)).stdout);
  assert.equal(catalog.models[0].credentialBinding, "env");
  await run(["config", "validate"], bound);
  await run(["setup"], bound);
  const slot = { kind: "providerCredential", sourceId, reference: "AREAL_CREDENTIAL_b" };
  const digest = createHash("sha256").update(JSON.stringify(slot)).digest("hex");
  await writeFile(join(home, "host/vault-slots", digest + ".json"), "{", { mode: 0o600 });
  await writeFile(config, base + provider("b") + provider("a"));
  const shell = { AREAL_CREDENTIAL_a: "synthetic-a" };
  const healthy = await run(["exec", "--no-session-name", "--model", "a:alpha", "probe"], shell);
  assert.match(healthy.stdout, /accepted/);
  await checkFailure(/AREAL_CREDENTIAL_b .*envelopeCorrupted/, shell, ["--model", "b:alpha"]);
  await checkFailure(/AREAL_CREDENTIAL_a .*missing/, {}, ["--model", "a:alpha"]);
  const status = JSON.parse((await run(["host", "status", "--json"])).stdout);
  assert.ok(live.generation);
  assert.equal(status.generation, live.generation);
  assert.equal(status.projects.length, 4);
  let archived = 0;
  for (const { service } of status.projects) {
    const client = await connect(service.endpoint, service.authFile);
    try {
      const ready = await client.call("areal/server/status", {});
      assert.equal(ready.readReady, true);
      assert.equal(ready.executionReady, true);
      const history = await client.call("thread/list", { limit: 10 });
      for (const { id } of history.data) {
        await client.call("thread/read", { threadId: id, includeTurns: true });
        archived++;
      }
    } finally {
      await client.close();
    }
  }
  assert.ok(archived > 0);
  await checkReadyReuse();
  await writeFile(config, base + provider("b") + "bad_field=true\n");
  await checkFailure(/config validate.*bad_field/);
  assert.deepEqual(requests, [true]);
} finally {
  model.closeAllConnections();
  model.close();
  // 停止回执早于 Host 写完退出记录，须等隔离目录对应的进程退出后再删除。
  const { pid, generation } = await readFixtureHost(env);
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  await run(["host", "stop", "--expected-generation", generation, "--cancel", "--json"]);
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") break;
      throw error;
    }
    assert.ok(Date.now() < deadline, `Host ${pid} did not exit`);
    await delay(50);
  }
  await rm(root, { recursive: true, force: true });
}
console.log("PASS isolated credential diagnostics");

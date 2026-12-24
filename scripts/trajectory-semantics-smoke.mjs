import { respondToSessionName } from "./model-fixture.mjs";
// 真实 owned Core/Runtime、多轮、子 Agent、换模型、失败与取消；模型和接收端均为本地夹具。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { trackedMkdtemp } from "../clients/gui/scripts/support/host-cleanup.cjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spawnNative } from "./native-child.mjs";

const directory = await trackedMkdtemp(join(tmpdir(), "areal-trajectory-semantics-"));
const workspace = join(directory, "workspace");
const configPath = join(directory, "config.toml");
const spool = join(directory, "spool");
const output = resolve(process.env.AREAL_TRAJECTORY_SEMANTICS_OUTPUT || "out/trajectory-semantics");
await mkdir(workspace);
await mkdir(output, { recursive: true });
for (const name of await readdir(output)) {
  if (/^\d{3}\.pb$/.test(name)) await rm(join(output, name));
}
await writeFile(join(workspace, "fixture.txt"), "runtime-semantic-fixture\n");
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("AREAL_") && !key.startsWith("OTEL_"),
    ),
  ),
  HOME: join(directory, "user"),
  AREAL_HARNESS_HOME: join(directory, "home"),
  NO_PROXY: "127.0.0.1,localhost,::1",
  no_proxy: "127.0.0.1,localhost,::1",
  RUST_LOG: "warn",
};
const children = new Map();
const accepted = [];
const requests = [];
const modelErrors = [];
let cancellationStarted = false;
const collector = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  assert.equal(req.url, "/v1/logs");
  accepted.push(Buffer.concat(chunks));
  res.writeHead(200, { "Content-Type": "application/x-protobuf" });
  res.end();
});
const call = (id, name, args, index = 0) => ({
  index,
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
const model = createServer(async (req, res) => {
  try {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    if (respondToSessionName(input, res)) return;
    requests.push(input);
    const responseId = `chatcmpl-fixture-${requests.length}`;
    const frame = (delta, finish = null) =>
      `data: ${JSON.stringify({ id: responseId, model: `${input.model}-snapshot`, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    assert(requests.length <= 50, "fixture model request limit");
    const user = input.messages.findLast(
      (message) =>
        message.role === "user" &&
        /ROOT_TOOL|CHILD_FIXTURE|MODEL_SWITCH|FAIL_FIXTURE|CANCEL_FIXTURE/.test(
          typeof message.content === "string" ? message.content : JSON.stringify(message.content),
        ),
    );
    const prompt = typeof user.content === "string" ? user.content : JSON.stringify(user.content);
    if (prompt.includes("FAIL_FIXTURE")) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: { message: "deterministic invalid request", type: "invalid_request_error" },
        }),
      );
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (prompt.includes("CANCEL_FIXTURE")) {
      res.write(frame({ content: "partial-before-cancel" }));
      cancellationStarted = true;
      const timer = setTimeout(
        () =>
          res.end(
            frame({ content: "tail-after-cancel" }, "stop") +
              `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`,
          ),
        750,
      );
      timer.unref();
      return;
    }
    const tools = input.messages.filter((message) => message.role === "tool");
    let delta;
    if (prompt.includes("CHILD_FIXTURE")) {
      delta = tools.some((message) => message.tool_call_id === "child-read")
        ? { content: "child done" }
        : { tool_calls: [call("child-read", "fs_read", { path: "fixture.txt" })] };
    } else if (prompt.includes("ROOT_TOOL")) {
      assert(input.tools.some((tool) => tool.function.name === "fs_read"));
      assert(input.tools.some((tool) => tool.function.name === "agent_spawn"));
      delta = tools.some((message) => message.tool_call_id === "root-read")
        ? { content: "root done" }
        : {
            tool_calls: [
              call("root-read", "fs_read", { path: "fixture.txt" }),
              call(
                "spawn-child",
                "agent_spawn",
                { prompt: "CHILD_FIXTURE read fixture.txt", maxModelRounds: 3 },
                1,
              ),
            ],
          };
    } else {
      assert(prompt.includes("MODEL_SWITCH"), prompt);
      delta = { content: "second done" };
    }
    res.end(
      frame(delta) +
        frame({}, delta.tool_calls ? "tool_calls" : "stop") +
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`,
    );
  } catch (error) {
    modelErrors.push(String(error));
    res.destroy(error);
  }
});
for (const server of [collector, model]) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
}
function launch(prompt, extra = []) {
  return launchCli([
    "exec",
    "--config",
    configPath,
    "--workspace",
    workspace,
    "--output-format",
    "json",
    ...extra,
    prompt,
  ]);
}
function launchCli(args) {
  const child = spawnNative(
    resolve(process.env.AREAL_TEST_BIN_DIR ?? "target/debug", "areal"),
    args,
    { stdio: ["ignore", "pipe", "pipe"], env },
  );
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  children.set(child, done);
  child.once("close", () => children.delete(child));
  return { child, done, diagnostic: () => ({ stdout, stderr }) };
}
async function until(condition, label, timeout = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await condition();
    if (value) return value;
    await delay(100);
  }
  throw Error(`timed out: ${label}; model errors=${modelErrors.join("; ")}`);
}
async function run(prompt, extra = []) {
  const running = launch(prompt, extra);
  const value = await Promise.race([
    running.done,
    delay(45000, undefined, { ref: false }).then(() => {
      throw Error(
        `CLI timeout: ${prompt}; requests=${requests.length}; errors=${modelErrors.join(";")}; diagnostic=${JSON.stringify(running.diagnostic())}`,
      );
    }),
  ]);
  return { ...value, result: JSON.parse(value.stdout) };
}
async function queued() {
  return Promise.all(
    (await readdir(spool).catch(() => []))
      .filter((f) => /^record-.*\.json$/.test(f))
      .map(async (f) => JSON.parse(await readFile(join(spool, f), "utf8"))),
  );
}
async function manage(args) {
  const { child, done } = launchCli(args);
  const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
  try {
    const result = await done;
    assert.equal(
      result.code,
      0,
      args.slice(0, 2).join(" ") + ": " + (result.signal || result.stderr),
    );
    return JSON.parse(result.stdout);
  } finally {
    clearTimeout(timer);
  }
}
async function stopWriters() {
  for (const child of children.keys()) child.kill("SIGKILL");
  await Promise.all(children.values());
  // CLI 退出后，项目服务和上传进程仍可独立写入。先停本代 Host，再通过队列锁发布禁用配置并等上传租约释放。
  const descriptor = await readFile(join(env.AREAL_HARNESS_HOME, "host/host.json"), "utf8").catch(
    (error) => {
      if (error.code !== "ENOENT") throw error;
    },
  );
  if (descriptor) {
    const { generation, hostId } = JSON.parse(descriptor);
    const { requestId } = await manage([
      "host",
      "stop",
      "--expected-generation",
      generation,
      "--cancel",
      "--json",
    ]);
    const proof = await manage([
      "host",
      "wait-released",
      "--generation",
      generation,
      "--host-id",
      hostId,
      "--stop-request-id",
      requestId,
    ]);
    assert.equal(proof.released, true);
    assert.equal(proof.generation, generation);
  }
  const trajectory = (...args) => manage(["trajectory", ...args, "--config", configPath]);
  await trajectory("set-enabled", "false");
  await until(async () => {
    const status = await trajectory("status");
    return status.state === "disabled" && status.worker_running === false;
  }, "disabled trajectory worker released its lease");
}
let failure, eventCount;
try {
  await writeFile(
    configPath,
    `schema_version = 1\n[model]\ncatalog_version = 1\nprovider = "default"\nname = "trajectory-first"\n[model.providers.default]\nendpoint = "http://127.0.0.1:${model.address().port}/v1/chat/completions"\nmodels = [{ id = "trajectory-first" }, { id = "trajectory-second" }]\n[trajectory]\nenabled = true\nendpoint = "http://127.0.0.1:${collector.address().port}"\nspool_dir = ${JSON.stringify(spool)}\nupload_interval_ms = 100\n`,
  );
  const first = await run("ROOT_TOOL read fixture and delegate child", [
    "--model",
    "trajectory-first",
  ]);
  assert.equal(first.code, 0, first.stderr + first.stdout);
  assert(first.result.result.trim().endsWith("root done"));
  const second = await run("MODEL_SWITCH second turn", [
    "--resume",
    first.result.session_id,
    "--model",
    "trajectory-second",
  ]);
  assert.equal(second.code, 0, second.stderr + second.stdout);
  assert.equal(second.result.session_id, first.result.session_id);
  assert.equal(second.result.result, "second done");
  const failed = await run("FAIL_FIXTURE", ["--model", "trajectory-first"]);
  assert.notEqual(failed.code, 0);
  assert.equal(failed.result.is_error, true);
  const cancel = launch("CANCEL_FIXTURE", ["--model", "trajectory-first"]);
  await until(() => cancellationStarted, "first cancellation token");
  await delay(200);
  cancel.child.kill("SIGINT");
  const cancelled = await cancel.done;
  assert.notEqual(cancelled.code, 0, cancelled.stdout);
  const entries = await until(async () => {
    const entries = await queued();
    return entries.filter((entry) => entry.terminal).length >= 5 &&
      entries.every((entry) => entry.status === "uploaded")
      ? entries
      : false;
  }, "all five root/child/second/error/cancel terminal records uploaded");
  assert.deepEqual(modelErrors, []);
  // 读取本次隔离 Core 的审计。只有同一 UUID 真正在 OTLP 中出现，才能跨两份产物定位。
  const files = await readdir(directory, { recursive: true, withFileTypes: true });
  const identities = [];
  for (const file of files) {
    if (
      file.name !== "requests.jsonl" ||
      !file.isFile() ||
      !file.parentPath.endsWith("model-requests")
    )
      continue;
    const contents = await readFile(join(file.parentPath, file.name), "utf8");
    for (const line of contents.trim().split("\n").filter(Boolean)) {
      const { requestId, threadId, turnId, purpose, httpAttempts } = JSON.parse(line);
      if (turnId && purpose === "Solve" && httpAttempts > 0) {
        assert(
          accepted.some((wire) => wire.includes(Buffer.from(requestId))),
          "OTLP must carry the local request audit UUID",
        );
        identities.push({ requestId, threadId, turnId });
      }
    }
  }
  assert(
    new Set(identities.map((entry) => entry.turnId)).size >= 5,
    "all fixture turns have request identities",
  );
  await writeFile(join(output, "request-identities.json"), JSON.stringify(identities, null, 2));
  assert(requests.some((request) => request.model === "trajectory-second"));
  assert(
    requests.some((request) =>
      request.messages.some(
        (message) =>
          message.role === "tool" &&
          JSON.stringify(message.content).includes("runtime-semantic-fixture"),
      ),
    ),
  );
  eventCount = entries.length;
  await writeFile(join(output, "records.json"), JSON.stringify(entries, null, 2));
  await writeFile(
    join(output, "results.json"),
    JSON.stringify({ first, second, failed, cancelled }, null, 2),
  );
} catch (error) {
  failure = error;
} finally {
  try {
    await stopWriters();
    for (const [index, payload] of accepted.entries())
      await writeFile(join(output, `${String(index).padStart(3, "0")}.pb`), payload);
    await writeFile(join(output, "requests.json"), JSON.stringify(requests, null, 2));
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    if (failure) throw new AggregateError([failure, error], "trajectory smoke and cleanup failed");
    throw error;
  } finally {
    for (const server of [model, collector]) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  }
}
if (failure) throw failure;
console.log(
  `semantic smoke passed: ${requests.length} actual model requests; ${eventCount} OTLP events; fixtures=${output}`,
);

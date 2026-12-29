import { connect } from "node:net";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { rawErrors, mixedLanguage } from "../../gui/scripts/ux-checks.mjs";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { respondToSessionName } from "../../../scripts/model-fixture.mjs";

const cwd = resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    repeat: { type: "string", default: "1" },
    out: { type: "string", default: join(cwd, ".nsh/l1-results") },
    "fork-only": { type: "boolean" },
    "check-open-baselines": { type: "boolean" },
  },
});
const repeats = Number(values.repeat);
assert(Number.isSafeInteger(repeats) && repeats > 0);
const binary = resolve(process.env.AREAL_TEST_BIN_DIR ?? join(cwd, "../../target/debug"), "areal");
const execute = promisify(execFile);
async function until(check, label) {
  const deadline = Date.now() + 15000;
  do {
    if (await check()) return;
    await delay(40);
  } while (Date.now() < deadline);
  throw Error("Timeout: " + label);
}
function gone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    if (e.code === "ESRCH") return true;
    throw e;
  }
}
// AppKit 原生 Switch 的 viewStyle 仅有透明度。在实际窗口截图上取左右圆心的 sRGB 像素。
async function contrast(out, report) {
  const samples = report.steps.filter((e) => e.name.startsWith("G7."));
  assert.equal(samples.length, 4);
  const swift = `import AppKit
 for path in CommandLine.arguments.dropFirst() {
 let image=NSBitmapImageRep(data:try Data(contentsOf:URL(fileURLWithPath:path)))!
 let scale=Double(image.pixelsWide)/1080
 for point in points {
 let c=image.colorAt(x:Int(point[0]*scale),y:Int(point[1]*scale))!.usingColorSpace(.sRGB)!
 print(c.redComponent,c.greenComponent,c.blueComponent)
 }
 }`;
  const lum = (rgb) =>
    rgb
      .split(" ")
      .reduce(
        (a, v, i) =>
          a +
          [0.2126, 0.7152, 0.0722][i] *
            (v <= 0.04045 ? v / 12.92 : ((Number(v) + 0.055) / 1.055) ** 2.4),
        0,
      );
  const points = (rows) =>
    rows.flatMap(({ frame: f }) =>
      [0.25, 0.75].map((frac) => [f.x + frac * f.width, f.y + f.height / 2]),
    );
  const dark = samples.filter((e) => e.name.startsWith("G7.dark."));
  const light = samples.filter((e) => e.name.startsWith("G7.light."));
  assert.equal(dark.length, 2);
  assert.deepEqual(points(dark), points(light));
  const script = "let points:[[Double]]=" + JSON.stringify(points(dark)) + "\n" + swift;
  const pixels = (
    await execute("swift", [
      "-e",
      script,
      ...["dark", "light"].map((s) => join(out, "switch-" + s + ".png")),
    ])
  ).stdout
    .trim()
    .split("\n");
  assert.equal(pixels.length, 8);
  for (const [i, row] of [...dark, ...light].entries()) {
    const a = lum(pixels[2 * i]),
      b = lum(pixels[2 * i + 1]);
    row.pixelContrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    assert(Number.isFinite(row.pixelContrast));
    assert.equal(row.checked, row.name.endsWith("feedback.switch") ? "true" : "false");
    if (row.checked === "false" && row.name.startsWith("G7.light."))
      report.baselines.push({
        id: "M13",
        killer: "G7.lightOff",
        detected: row.pixelContrast < 4.5,
        ratio: row.pixelContrast,
        minimum: 4.5,
      });
    else assert(row.pixelContrast >= 4.5, row.name + " pixel contrast");
  }
}

async function run(out) {
  const began = Date.now();
  await mkdir(out, { recursive: true });
  const root = await realpath(await mkdtemp("/tmp/nsh-l1-"));
  const home = join(root, "registry");
  const active = join(root, "active"),
    cold = join(root, "cold");
  const env = {
    HOME: root,
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    SHELL: "/bin/sh",
    TMPDIR: join(root, "tmp"),
    AREAL_HARNESS_HOME: home,
    AREAL_HARNESS_SERVICE_HOME: home,
    AREAL_CORE_HOME: join(root, "core"),
    AREAL_GUI_USER_DATA: join(root, "gui"),
    AREAL_CORE_USER_HOME: root,
    AREAL_CORE_BIN: binary,
    OTEL_SDK_DISABLED: "true",
    NO_PROXY: "127.0.0.1,localhost",
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"),
  };
  const cli = async (...args) => {
    const job = execute(binary, args, { env, cwd: active, timeout: 20000 });
    job.child.stdin.end();
    return JSON.parse((await job).stdout);
  };
  const pids = new Set(),
    calls = [];
  const report = {
    generations: [],
    calls,
    steps: [],
    baselines: [],
    controls: [],
    readbacks: [],
    retries: 0,
  };
  let controlError;
  let host, generation, wrapper, projectId, seed, plugin;
  async function record() {
    const rows = (await execute("ps", ["-axo", "pid=,ppid="])).stdout
      .trim()
      .split("\n")
      .map((l) => l.trim().split(/\s+/).map(Number));
    for (let size = -1; size !== pids.size;) {
      size = pids.size;
      for (const [pid, parent] of rows) if (pids.has(parent)) pids.add(pid);
    }
  }
  async function start() {
    generation = undefined;
    host = spawn(binary, ["host", "run"], { cwd: root, env, stdio: "ignore" });
    await once(host, "spawn");
    pids.add(host.pid);
    await until(async () => {
      assert.equal(host.exitCode, null);
      const raw = await readFile(join(home, "host/auth-binding.json"), "utf8").catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
      if (!raw) return false;
      const id = JSON.parse(raw).identity;
      assert.equal(id.pid, host.pid);
      generation = id.generation;
      report.generations.push({ pid: host.pid, generation });
      return Boolean(generation);
    }, "Host binding");
  }
  async function stop() {
    if (!host?.pid) return;
    await record();
    try {
      if (generation && !gone(host.pid))
        assert.equal(
          (await cli("host", "stop", "--expected-generation", generation, "--cancel", "--json"))
            .state,
          "completed",
        );
    } finally {
      if (!generation) host.kill();
      try {
        await until(() => [...pids].every(gone), "Host and descendants ESRCH");
      } catch (error) {
        // 清理失败必须保持红灯，仅向本轮记录过且仍属于隔离目录的进程发送信号。
        for (const pid of [...pids].reverse()) {
          if (gone(pid)) continue;
          const owner = await execute("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]).catch(
            () => null,
          );
          if (
            owner?.stdout
              .split("\n")
              .some((line) => line === "n" + root || line.startsWith("n" + root + "/"))
          )
            process.kill(pid, "SIGKILL");
        }
        await until(() => [...pids].every(gone), "isolated process cleanup");
        throw error;
      }
    }
  }
  const status = async () => (await cli("host", "status", "--json")).projects;
  async function rpc(method, params) {
    const socket = connect(join(home, "host/control.sock"));
    socket.setTimeout(8000, () => socket.destroy(Error("control timeout")));
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const send = async (method, params) => {
      const id = randomUUID();
      socket.write(JSON.stringify({ version: 1, id, method, params }) + "\n");
      for (;;) {
        const line = await lines.next();
        assert(!line.done, method + " control closed");
        const reply = JSON.parse(line.value);
        if (reply.method) continue;
        assert.equal(reply.id, id);
        if (reply.error) throw Error(method + " " + reply.error.code + " " + reply.error.message);
        return reply.result;
      }
    };
    try {
      await once(socket, "connect");
      const hello = await send("hello", {
        authToken: JSON.parse(await readFile(join(home, "host/auth.json"), "utf8")),
        protocolVersions: [1],
        capabilities: ["nativeDesktopV2", "lifecycleV2"],
      });
      assert.equal(hello.generation, generation);
      if (typeof method === "function") {
        const origin = "areal-nsh://app";
        const ticket = await send("web.ticket", {
          origin,
          ownerNonce: hello.ownerNonce,
          expectedGeneration: generation,
        });
        const ws = new WebSocket(ticket.websocketUrl, { headers: { Origin: origin } });
        try {
          await once(ws, "open", { signal: AbortSignal.timeout(5000) });
          const rpc = async (method, params, context, commandId) => {
            const id = randomUUID();
            const reply = new Promise((resolve, reject) => {
              const timeout = setTimeout(() => reject(Error(method + " timeout")), 6000);
              ws.onmessage = ({ data }) => {
                const frame = JSON.parse(data);
                if (frame.id !== id) return;
                clearTimeout(timeout);
                if (frame.error) reject(Error(method + " " + frame.error.code));
                else resolve(frame.result);
              };
            });
            ws.send(JSON.stringify({ version: 1, id, method, params, context, commandId }));
            return reply;
          };
          await rpc("hello", {
            ticket: ticket.ticket,
            expectedGeneration: generation,
            protocolVersions: [1],
            capabilities: [
              "gui-read-v1",
              "gui-write-v1",
              "sessionOpenAutoV1",
              "persistedHistoryV1",
            ],
          });
          return await method(rpc);
        } finally {
          ws.close();
        }
      }
      return await send(
        method,
        method.startsWith("schedules.") ? params : { expectedGeneration: generation, ...params },
      );
    } finally {
      socket.destroy();
    }
  }
  const project = async (dir) => (await status()).find((p) => p.registration.workspace === dir);
  const session = () =>
    rpc(
      async (call) =>
        (
          await call(
            "session.open",
            { threadId: seed.session_id, view: "conversation", mode: "auto" },
            { projectId },
          )
        ).snapshot.thread.desktop.configuration,
    );

  const pluginState = () => rpc("plugins.read", { operation: "plugin", id: plugin, projectId });
  async function writes() {
    const tasks = (await rpc("schedules.list", {})).tasks;
    const cfg = await session();
    const observed = {
      model: (await rpc("providers.read", { operation: "list" })).defaultModel.modelId,
      feedback: (await rpc("feedback.read", { operation: "status" })).opted_in,
      rounds: cfg.options.maxModelRounds,
      enabled: (await pluginState()).enabled,
      schedules: tasks.length,
      objective: JSON.stringify(tasks).includes("L1 review"),
    };
    report.readbacks.push(observed);
    assert.deepEqual(observed, {
      model: "fixture-alt",
      feedback: false,
      rounds: 8,
      enabled: true,
      schedules: 1,
      objective: true,
    });
  }
  const actions = ["info", "wake", "idle", "writes", "restart-host"];
  const control = "/__control/" + randomUUID() + "/";
  async function handle(action, res) {
    assert.equal(action, actions[report.controls.length]);
    const marker = join(wrapper, action + ".png");
    // 仅在测试端落下对应的原生截图后推进，不以渲染耗时推断请求已完成。
    while (
      !res.destroyed &&
      !(await access(marker).then(
        () => true,
        () => false,
      ))
    )
      await delay(40);
    if (res.destroyed) return;
    const current = await project(cold);
    const detail = { action, state: current.state, generation };
    report.controls.push(detail);
    if (action === "info") assert.equal(current.state, "stopped");
    if (action === "wake" || action === "idle") {
      assert.equal(current.state, "ready");
      assert.notEqual(current.service.generation, report.seedGeneration);
      const cfg = await session();
      Object.assign(detail, {
        revision: cfg.revision,
        readOnly: cfg.options.readOnly,
        permission: cfg.options.permissionPreset,
      });

      if (action === "wake") {
        assert(
          cfg.revision > report.seedRevision &&
            cfg.options.readOnly &&
            cfg.options.appendInstructions.includes("plan mode"),
        );
      } else {
        assert(cfg.revision > report.controls[1].revision);
        assert.equal(cfg.options.permissionPreset, "autoReview");
        await record();
        await cli(
          "service",
          "stop",
          "--workspace",
          cold,
          "--expected-generation",
          current.service.generation,
          "--cancel",
          "--json",
        );
        assert.equal((await project(cold)).state, "stopped");
      }
    }
    if (action === "writes") await writes();
    if (action === "restart-host") {
      const prior = generation;
      await stop();
      await start();
      assert.notEqual(generation, prior);
      // 完整停机清空了项目服务，按原启动参数恢复项目，客户端仍须自行重连。
      await rpc((call) => call("project.activate", {}, { projectId }));
      await writes();
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ generation, state: current.state }));
  }
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      if (req.method === "POST" && req.url.startsWith(control)) {
        await handle(req.url.slice(control.length), res);
        return;
      }
      const body = JSON.parse(raw);
      if (respondToSessionName(body, res)) return;
      const users = body.messages
        .filter((m) => m.role === "user")
        .map((m) => JSON.stringify(m.content));
      const id = [
        ...users
          .join(" ")
          .matchAll(
            /\[(seed|slow-stream|side-stream|queued-followup|followup|fast-retry|post-restart)\]/g,
          ),
      ].at(-1)?.[1];

      assert(id, "missing model route");
      const call = {
        id,
        generation,
        history: users.some((u) => u.includes("[seed]")),
        chunks: 0,
        done: false,
        closed: false,
      };
      calls.push(call);
      res.on("close", () => {
        call.closed = true;
      });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      function send(content) {
        call.chunks++;
        res.write(
          "data: " +
            JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] }) +
            "\n\n",
        );
      }
      send("Reply " + id);
      if (id === "slow-stream" || id === "side-stream") {
        const timer = setInterval(() => {
          send(" tick" + call.chunks);
          if (id === "slow-stream" && call.chunks === 12) clearInterval(timer);
          if (id === "side-stream" && call.chunks === 8) {
            clearInterval(timer);
            finish();
          }
        }, 150);
        res.on("close", () => clearInterval(timer));
        return;
      }
      finish();
      function finish() {
        call.done = true;
        res.end(
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
      }
    } catch (e) {
      controlError ??= e;
      res.destroy();
    }
  });
  try {
    const receipt = await execute(
      process.execPath,
      [
        "--experimental-transform-types",
        "--test",
        "--test-reporter=tap",
        "--test-name-pattern=manual native receipt",
        "tests/localHostTransport.test.mjs",
      ],
      { cwd },
    ).catch((e) => e);
    if (receipt.code) {
      if (
        receipt.stdout.includes("stillUnknown") &&
        receipt.stdout.includes("rejected") &&
        receipt.stdout.includes("ERR_ASSERTION")
      ) {
        report.killer = "J4.receipt";
        throw Error("native.receipt returned stillUnknown instead of rejected");
      }
      throw Error("native receipt probe failed to run");
    }
    assert.match(receipt.stdout, /ok 1 - manual native receipt/);
    report.steps.push({ name: "J4.receipt" });
    for (const path of [
      home,
      active,
      cold,
      env.TMPDIR,
      env.AREAL_CORE_HOME,
      env.AREAL_GUI_USER_DATA,
    ])
      await mkdir(path, { mode: 0o700 });
    for (const dir of [active, cold]) {
      const git = (...args) => execute("git", args, { env, cwd: dir });
      await git("init", "-q");
      await git(
        "-c",
        "user.name=L1",
        "-c",
        "user.email=l1@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "seed",
      );
    }
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = server.address().port;
    const config = join(home, "config.toml");
    await writeFile(
      config,
      `schema_version=1
[model]
catalog_version=1
provider="fixture"
name="fixture"
[model.providers.fixture]
protocol="chat-completions"
endpoint="http://127.0.0.1:${port}/v1/chat/completions"
models=[{id="fixture",enabled=true},{id="fixture-alt",enabled=true}]
[trajectory]
enabled=false
endpoint="http://127.0.0.1:1/ingest"
spool_dir="${root}/spool"
`,
      { mode: 0o600 },
    );
    await start();
    const args = (dir) => [
      "--workspace",
      dir,
      "--config",
      config,
      "--allow-write",
      "--permissions",
      "ASK_PERMISSIONS",
    ];
    seed = await cli(
      "exec",
      "[seed] cold history",
      "--output-format",
      "json",
      "--no-session-name",
      "--model",
      "fixture:fixture",
      ...args(cold),
    );
    assert(seed.session_id);
    await record();

    if (values["fork-only"]) {
      const parent = await project(cold);
      const projectId = parent.registration.projectId;
      const serviceGeneration = parent.service.generation;
      const runnerEnv = { ...process.env, ...env, HOME: process.env.HOME };
      delete runnerEnv.AREAL_NSH_TICKET_FILE;
      await execute("scripts/nsh.sh", ["test", "verification/L1Fork.test.tsx"], {
        cwd, env: runnerEnv, maxBuffer: 4 * 1024 * 1024,
      });
      await rpc(async (call) => {
        const shell = await call("shell.subscribe", {});
        const items = shell.snapshot.projects.find((p) => p.projectId === projectId).summaries.items;
        assert.equal(items.length, 2);
        const child = items.find((item) => item.id !== seed.session_id);
        assert(child);
        const { snapshot } = await call(
          "session.open",
          { threadId: child.id, view: "conversation", mode: "live" },
          { projectId, serviceGeneration },
        );
        assert.equal(snapshot.thread.turns.length, 0);
        assert.equal(snapshot.thread.conversation.kind, "fork");
        assert(snapshot.thread.conversation.historySeed.snapshotId);
        report.steps.push({ name: "fork", threadId: child.id, serviceGeneration });
      });
      assert.deepEqual(calls.map((c) => c.id), ["seed"]);
      return report;
    }

    await cli("host", "ensure", ...args(active), "--json");
    const dormant = await project(cold),
      live = await project(active);

    assert.equal(live.state, "ready");

    projectId = dormant.registration.projectId;
    const schedules = await rpc("schedules.list", {});
    assert.equal(schedules.tasks.length, 0);
    assert.equal(
      (await rpc("providers.read", { operation: "list" })).defaultModel.modelId,
      "fixture",
    );
    assert.equal((await rpc("feedback.read", { operation: "status" })).opted_in, true);
    for (const name of [".agents/plugins", "pkg/.codex-plugin", "pkg/skills/sample"])
      await mkdir(join(cold, name), { recursive: true });
    await writeFile(
      join(cold, ".agents/plugins/marketplace.json"),
      JSON.stringify({ name: "local", plugins: [{ name: "l1-sample", source: "./pkg" }] }),
    );
    await writeFile(
      join(cold, "pkg/.codex-plugin/plugin.json"),
      JSON.stringify({ name: "l1-sample", version: "1.0.0" }),
    );
    await writeFile(
      join(cold, "pkg/skills/sample/SKILL.md"),
      "---\nname: sample\ndescription: fixture\n---\nSample.",
    );
    await record();
    await mkdir(join(cwd, ".nsh/l1"), { recursive: true });
    wrapper = await mkdtemp(join(cwd, ".nsh/l1/run-"));
    plugin = (await rpc("plugins.read", { operation: "plugins", projectId })).data.find(
      (p) => p.name === "l1-sample",
    )?.id;
    const pluginWrite = async (operation, extra = {}) => {
      const { revision } = await rpc("plugins.read", { operation: "plugins", projectId });
      const result = await rpc("plugins.command", {
        operation,
        projectId,
        id: plugin,
        expectedRevision: revision,
        commandId: randomUUID(),
        ...extra,
      });
      assert.equal(result.admissionState, "accepted");
      return result.receipt;
    };
    assert(plugin);
    const preview = await pluginState();

    const installed = await pluginWrite("pluginInstall", {
      source: preview.source,
      expectedDigest: preview.admissionDigest ?? preview.sourceDigest,
    });
    assert(installed.installed);
    if ((await pluginState()).enabled) await pluginWrite("pluginConfigure", { enabled: false });
    await rpc(async (call) =>
      until(async () => {
        const shell = await call("shell.subscribe", {});
        return shell.snapshot.projects
          .find((p) => p.projectId === projectId)
          ?.summaries?.items?.some((i) => i.id === seed.session_id);
      }, "seed in Host navigation cache"),
    );
    report.seedRevision = (await session()).revision;
    const now = await project(cold);
    report.seedGeneration = now.service.generation;
    await cli(
      "service",
      "stop",
      "--workspace",
      cold,
      "--expected-generation",
      now.service.generation,
      "--cancel",
      "--json",
    );
    const options = { wrapper, plugin, cold: projectId, thread: seed.session_id, out };
    const file = join(wrapper, "run-l1.test.tsx");
    await writeFile(
      file,
      `import { journeys } from "../../../verification/L1Journeys.test.tsx";journeys(${JSON.stringify(options)});`,
    );
    await writeFile(
      join(wrapper, "Connected.tsx"),
      `import "../../../App";import { Storage } from "nsh";
 async function controls(){for(const action of ${JSON.stringify(actions)}){
 const r=await fetch("http://127.0.0.1:${port}${control}"+action,{method:"POST"});
 await Storage.setItem("l1."+action,await r.text());
 }}
 void controls().catch(e=>console.log(String(e)));`,
    );
    const runnerEnv = { ...process.env, ...env, HOME: process.env.HOME };
    delete runnerEnv.AREAL_NSH_TICKET_FILE;
    async function suite(args) {
      const task = await execute("scripts/nsh.sh", ["test", ...args], {
        cwd,
        env: runnerEnv,
        maxBuffer: 4 * 1024 * 1024,
      }).catch((e) => e);
      const log = task.stdout + "\n" + task.stderr;
      const events = log
        .split(/\r?\n/)
        .filter((l) => l.startsWith("L1_EVENT "))
        .map((l) => JSON.parse(l.slice(9)));
      for (const event of events) {
        if (event.id && event.detected !== undefined) {
          report.baselines.push(event);
          continue;
        }
        if (event.error) {
          report.killer ??= event.killer;
          continue;
        }
        if (event.texts) {
          const copy = event.texts.join(" ");
          const locale = event.texts.includes("新对话") ? "zh-CN" : "en";
          const errors = rawErrors(copy, { locale });
          if (locale === "zh-CN") errors.push(...mixedLanguage(copy));
          if (/\b(?:DEBUG|NaN|undefined|null|UNKNOWN)\b|\[object Object\]/.test(copy))
            errors.push("debug text");
          assert.deepEqual(errors, [], "G8 " + event.name + " " + errors);
          delete event.texts;
        }
        report.steps.push(event);
      }
      if (controlError) {
        report.killer = null;
        throw controlError;
      }
      if (task instanceof Error) {
        console.error(log.slice(-3800));
        throw Error(events.find((e) => e.error)?.error ?? "NSH test failed");
      }
    }
    await suite(["--target", "macos", "--headless", relative(cwd, file)]);
    assert.equal(host.exitCode, null);
    assert.deepEqual(
      report.controls.map((c) => c.action),
      actions,
    );
    assert.deepEqual(
      calls.map((c) => c.id),
      [
        "seed",
        "followup",
        "slow-stream",
        "queued-followup",
        "fast-retry",
        "side-stream",
        "post-restart",
      ],
    );
    assert(calls[1].history && calls.at(-1).history);
    assert.equal(calls.at(-1).generation, generation);
    for (const call of calls) {
      assert(call.closed && call.done === (call.id !== "slow-stream"), call.id);
      if (call.id.endsWith("-stream")) assert(call.chunks >= 3);
    }
    for (const step of [
      "J1-stream",
      "J1",
      "J2",
      "J3",
      "J4",
      "J5",
      "J4-reopened",
      "J4.session",
      "J4.trajectory",
      "J4.mobile",
    ])
      assert(
        report.steps.some((e) => e.name === step),
        step,
      );
    await suite(["verification/L1Mounts.test.tsx"]);
    assert(report.steps.some((s) => s.name === "G6.scroll"));
    const mounts = report.steps.find((e) => e.name === "G4.mounts");
    assert(mounts?.mountItems > 0 && mounts.after.commits > mounts.before.commits, "missing stream commit");
    if (mounts.mountItems > 20) {
      report.killer = "G4.mounts";
      throw Error("G4 excess mounts " + mounts.mountItems);
    }
    assert(report.steps.some(e => e.name === "G3.shift"));
    const menus = report.steps.filter((e) => e.name.startsWith("G5."));
    assert.equal(menus.length, 5);
    assert(menus.every((e) => e.dy === 0 && e.dh === 0));
    await contrast(out, report);
    assert.equal(report.baselines.length, 2);
    if (values["check-open-baselines"])
      assert.deepEqual(
        report.baselines
          .filter((b) => b.detected)
          .map((b) => b.id)
          .sort(),
        ["M13", "M7"],
      );
  } catch (error) {
    report.error = error.message.slice(0, 500);
  } finally {
    try {
      await stop();
    } catch (e) {
      report.error = e.message;
      report.killer = null;
    }
    server.closeAllConnections();
    server.close();
    if (wrapper) await rm(wrapper, { recursive: true, force: true });
    await execute("chmod", ["-R", "u+rwX", root]);
    await rm(root, { recursive: true, force: true });
    report.pids = [...pids];
    report.lingering = report.pids.filter((pid) => !gone(pid));
    report.cleanup = !report.lingering.length;
    report.wallMs = Date.now() - began;
    if (report.wallMs >= 120000 || !report.cleanup) {
      report.error = "wall time or cleanup failed";
      report.killer = null;
    }
    for (const finding of report.baselines) finding.status = "baseline_open";
    report.status = report.error ? "FAIL" : "PASS";
    await save(join(out, "l1-report.json"), report);
    console.log(report.status, report.wallMs, "ms", report.killer ?? "", report.error ?? "");
  }
  return report;
}
const save = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + "\n");
const runs = [];
for (let i = 1; i <= repeats; i++) {
  const result = await run(resolve(values.out, "run-" + i));
  runs.push(result);
  if (result.status !== "PASS") {
    process.exitCode = 1;
    break;
  }
}
await save(resolve(values.out, "l1-report.json"), {
  runs,
  retries: 0,
  passed: runs.filter((r) => r.status === "PASS").length,
  requested: repeats,
});

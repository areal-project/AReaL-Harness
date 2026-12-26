import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { resolveBrowserWorker } from "../clients/gui/scripts/support/acceptance-binary.mjs";
import { seedHostPublication } from "../clients/gui/scripts/support/host-publication.mjs";
import { connect } from "./core-ws-client.mjs";
import { respondToSessionName } from "./model-fixture.mjs";

const require = createRequire(import.meta.url);
const { HostClient } = createRequire(new URL("../clients/gui/app/package.json", import.meta.url))(
  "@areal/client/node",
);
const repository = await realpath(new URL("..", import.meta.url).pathname);
let root, home, user, configPath, evidence;
const binary = process.env.AREAL_TEST_BIN_DIR
  ? resolve(process.env.AREAL_TEST_BIN_DIR, "areal")
  : process.env.AREAL_CORE_BIN || join(repository, ".local/shared-host-bin/areal");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const host = new HostClient({ nativeDesktop: true });
const coreClients = [];
let modelFailure;
let linkedSkillRead = false;
let desktopProvider;
const desktopModelTools = [];
const model = createServer(async (request, response) => {
  try {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    if (respondToSessionName(body, response)) return;
    evidence.modelRequests.push({ at: Date.now(), model: body.model });
    const text = (message) =>
      typeof message.content === "string"
        ? message.content
        : (message.content ?? []).map((part) => part.text ?? "").join("\n");
    const context = (body.messages ?? [])
      .map(text)
      .filter((value) => value.includes("Current authoritative goal: "))
      .at(-1);
    const goal = context && JSON.parse(context.split("Current authoritative goal: ").at(-1));
    if ((body.messages ?? []).some((message) => text(message).includes("HOST_SCHEDULE_desktop"))) {
      const tools = (body.tools ?? []).map((tool) => tool.function?.name);
      desktopModelTools.push(tools);
      if (desktopProvider) {
        assert(tools.includes("browser_v1"), "online schedule advertises Browser");
        await desktopProvider.close();
        desktopProvider = undefined;
      }
    }
    const skillResults = (body.messages ?? []).filter((message) => message.role === "tool");
    const listed = skillResults.find((message) => message.tool_call_id === "linked-schedule-list");
    const readLinked = skillResults.find(
      (message) => message.tool_call_id === "linked-schedule-read",
    );
    let skillTool;
    if (JSON.stringify(body.messages).includes("HOST_SCHEDULE_managed") && !readLinked) {
      if (!listed) skillTool = { id: "linked-schedule-list", name: "skill_list", args: {} };
      else {
        const skill = JSON.parse(listed.content).data.find((item) => item.id === "linked-skill");
        assert.ok(skill, "scheduled agent sees the linked skill");
        skillTool = {
          id: "linked-schedule-read",
          name: "skill_load",
          args: { skill: { id: skill.id, revision: skill.revision } },
        };
      }
    }
    if (readLinked) {
      assert.match(JSON.parse(readLinked.content).text, /Linked schedule instructions/);
      linkedSkillRead = true;
    }
    if (browserModel?.tools && JSON.stringify(body.messages).includes("HOST_SCHEDULE_candidate")) {
      const tools = body.tools.map((t) => t.function?.name);
      browserModel.tools.push(tools);
      if (browserModel.disconnect) {
        assert(tools.includes("browser_v1"));
        browserModel.disconnect();
        delete browserModel.disconnect;
      }
    }
    if (
      browserModel &&
      !browserModel.sent &&
      JSON.stringify(body.messages).includes("HOST_SCHEDULE_candidate")
    ) {
      assert(body.tools.some((tool) => tool.function?.name === "browser_v1"));
      browserModel.ready = true;
      // 模型等待的总时限要覆盖 Host 打开页面（30 秒）、恢复回执、订阅和首帧。
      const pageId = await until(() => browserModel.pageId, "open before scheduled click", 45000);
      const next = browserModel.audit.shift();
      browserModel.sent = !browserModel.audit.length;
      skillTool = { name: "browser_v1", args: next(pageId) };
    }
    const tool =
      skillTool ??
      (goal?.goal?.limitsPending
        ? { name: "goal_set_limits", args: { expectedRevision: goal.revision, sources: {} } }
        : goal && goal.goal.report?.status !== "complete"
          ? {
              name: "goal_update",
              args: {
                expectedRevision: goal.revision,
                status: "complete",
                summary: "HOST_SCHEDULE_DONE",
                evidence: ["Local deterministic schedule fixture."],
                remaining: [],
              },
            }
          : null);
    const delta = tool
      ? {
          tool_calls: [
            {
              index: 0,
              id: tool.id ?? randomUUID(),
              type: "function",
              function: { name: tool.name, arguments: JSON.stringify(tool.args) },
            },
          ],
        }
      : { content: "HOST_SCHEDULE_DONE" };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const frame of [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] },
      {
        choices: [],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      },
    ])
      response.write(`data: ${JSON.stringify(frame)}\n\n`);
    response.end("data: [DONE]\n\n");
  } catch (error) {
    modelFailure = error;
    response.destroy(error);
  }
});
async function setup(electronCandidate) {
  root = await realpath(await mkdtemp("/tmp/ah-host-schedules-"));
  home = join(root, "host");
  user = join(root, "user");
  evidence = {
    root,
    binary,
    binarySha256: hash(await readFile(binary)),
    scriptSha256: hash(await readFile(new URL(import.meta.url))),
    commit: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repository,
      encoding: "utf8",
    }).trim(),
    diffSha256: hash(
      execFileSync("git", ["diff", "HEAD"], { cwd: repository, maxBuffer: 16 * 1024 * 1024 }),
    ),
    checks: [],
    hosts: [],
    modelRequests: [],
    cleanup: [],
    excluded: [
      ...(electronCandidate ? [] : ["Electron UI"]),
      "Keychain",
      "external model",
      "physical phone",
      "installed package",
    ],
  };
  await mkdir(user);
  const linkedSkillRoot = join(root, "external-skill");
  await mkdir(linkedSkillRoot);
  await writeFile(
    join(linkedSkillRoot, "SKILL.md"),
    "---\nname: Linked skill\ndescription: Scheduled fixture\n---\nLinked schedule instructions.\n",
  );
  await mkdir(join(user, ".agents/skills"), { recursive: true });
  await symlink(linkedSkillRoot, join(user, ".agents/skills/linked-skill"));
  await new Promise((done) => model.listen(0, "127.0.0.1", done));
  configPath = join(user, "config.toml");
  await writeFile(
    configPath,
    `schema_version=1\n[model]\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:${model.address().port}/v1/chat/completions"\n[permissions]\nmode="ASK_PERMISSIONS"\n`,
  );
}
async function until(check, label, timeout = 60000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (modelFailure) throw modelFailure;
    const result = await check();
    if (result) return result;
    assert(Date.now() < deadline, `Timeout: ${label}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}
async function startHost() {
  await host.connectOrStart(home, binary);
  host.requireCapability("scheduledActivation");
  const identity = JSON.parse(
    await readFile(join(home, "host/auth-binding.json"), "utf8"),
  ).identity;
  evidence.hosts.push(identity);
  return identity;
}
async function waitExit(pid) {
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    assert(Date.now() < deadline, `owned Host ${pid} must exit`);
    await new Promise((done) => setTimeout(done, 50));
  }
}
async function stopHost() {
  const identity = JSON.parse(
    await readFile(join(home, "host/auth-binding.json"), "utf8"),
  ).identity;
  const receipt = await host.stop(randomUUID(), host.generation, "ifIdle");
  assert.equal(receipt.state, "completed", JSON.stringify(receipt));
  host.close();
  await waitExit(identity.pid);
  evidence.cleanup.push({ pid: identity.pid, stopped: true });
}
async function status(id) {
  return (await host.status()).projects.find((project) => project.registration.projectId === id);
}
async function readTask(project) {
  const directory = join(project.registration.dataDir, "desktop");
  const catalog = JSON.parse(await readFile(join(directory, "task-mode.json"), "utf8"));
  const entry = catalog.tasks[hash(project.task.id)];
  assert(entry, "published catalog retains seeded task");
  const bytes = await readFile(join(directory, "task-ledger", entry.body));
  assert.equal(hash(bytes), entry.body, "committed task body digest");
  assert.equal(bytes.length, entry.hot_bytes, "committed task body length");
  return JSON.parse(bytes);
}
async function seed(id, at, paused = false, managed = false) {
  const workspace = join(root, id);
  const dataDir =
    id === "candidate" && paused
      ? join(root, "core", "aaaaaaaaaaaaaaaaaaaaaaaa", "state")
      : join(root, `${id}-state`);
  const scratch = join(root, `${id}-scratch`);
  await mkdir(workspace, { recursive: true });
  await mkdir(scratch);
  const registration = {
    projectId: id,
    workspace,
    dataDir,
    source: { kind: "cli" },
    defaultBinding: true,
  };
  if (id === "candidate" && paused) {
    const recorded = (await host.listProjects()).projects.find((item) => item.projectId === id);
    assert.deepEqual(recorded, registration);
  } else {
    await host.registerProject(randomUUID(), registration);
  }
  const launchInputs = {
    workspace,
    cwd: workspace,
    configHome: user,
    homedir: user,
    configPath,
    environment: { PATH: process.env.PATH, NO_PROXY: "127.0.0.1,localhost,::1" },
    credentialNames: [],
    options: {
      workspace,
      data_dir: dataDir,
      scratch,
      allow_write: true,
      allow_network: false,
      allow_concurrent_writes: false,
      read_only_path: [],
      task_credential_command: [],
      no_deployment_mcp: false,
      sandbox_profile: "native",
    },
  };
  if (managed) {
    const builtin = join(root, "fixture-builtin");
    const skill = join(workspace, ".agents", "skills", "scheduled-skill");
    await mkdir(builtin, { recursive: true });
    await mkdir(skill, { recursive: true });
    await writeFile(join(builtin, "SKILL.md"), "# Local builtin fixture\n");
    await writeFile(
      join(skill, "SKILL.md"),
      "---\nname: Scheduled skill\ndescription: First\n---\n",
    );
    const deployment = join(root, `${id}-deployment.json`);
    await writeFile(
      deployment,
      JSON.stringify({
        profiles: [
          {
            id: "fixture-standard",
            revision: "base",
            displayName: "Managed fixture",
            instructions: "Complete the task.",
          },
        ],
        skills: [
          {
            id: "openai-skill-creator",
            revision: "fixture-builtin",
            root: builtin,
            metadata: { name: "Local builtin fixture", description: "Deterministic test only." },
          },
        ],
      }),
    );
    launchInputs.deploymentPath = deployment;
    launchInputs.schedulePreparation = {
      kind: "managed",
      resourceStatePath: join(root, "resources.json"),
      userManagedSkillsRoot: join(user, "managed-skills"),
      projectManagedSkillsRoot: join(workspace, "managed-skills"),
      projectResourceScope: id,
      defaultProfile: { id: "fixture-standard", revision: "base" },
    };
  }
  const ensured = await host.ensureProject(randomUUID(), id, launchInputs);
  assert.equal(ensured.project.state, "ready", JSON.stringify(ensured));
  const core = await connect(ensured.service.endpoint, ensured.service.authFile);
  coreClients.push(core);
  const source = await core.call("areal/thread/start", { requestId: randomUUID(), cwd: workspace });
  const anchor = await core.call("areal/thread/start", { requestId: randomUUID(), cwd: workspace });
  const task = await core.call("areal/task/create", {
    requestId: randomUUID(),
    sourceThreadId: source.thread.id,
    model: { providerId: "fixture", modelId: "fixture" },
    threadId: anchor.thread.id,
    mode: "scheduled",
    objective: `HOST_SCHEDULE_${id}`,
    interactionMode: "interactive",
    scheduleV2: {
      version: 1,
      rule: { kind: "onceIso", atIso: new Date(at * 1000).toISOString().replace(".000Z", "Z") },
      misfire: { kind: "coalesce" },
      overlap: "skip",
    },
  });
  if (paused)
    await core.call("areal/task/pause", {
      requestId: randomUUID(),
      taskId: task.id,
      expectedRevision: task.revision,
    });
  await core.close();
  return { registration, launchInputs, task, service: ensured.service };
}
let browserModel;
async function browserInputs(core, headed) {
  const { chmod, access, constants } = await import("node:fs/promises");
  const automation = join(repository, "clients/gui/packages/browser-automation");
  const { serveModeB } = require(join(automation, "dist/modeBBroker.cjs"));
  const library = await realpath(join(automation, "node_modules/playwright-core"));
  const { registry } = require(join(library, "lib/server/registry/index.js"));
  const pin = async (file) => ({ path: await realpath(file), sha256: hash(await readFile(file)) });
  const worker = await pin(join(automation, "dist/modeBWorker.cjs"));
  await chmod(worker.path, 0o700);
  const chromePath = registry
    .findExecutable(headed ? "chromium" : "chromium-headless-shell")
    .executablePath();
  async function ensureInput(path, program, args) {
    try {
      await access(path, constants.X_OK);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      execFileSync(program, args, { cwd: repository, stdio: ["ignore", "inherit", "inherit"] });
      await access(path, constants.X_OK);
    }
  }
  await ensureInput(chromePath, process.execPath, [
    join(library, "cli.js"),
    "install",
    "chromium",
    headed ? "--no-shell" : "--only-shell",
  ]);
  const runtimePath = await resolveBrowserWorker(repository, core);
  const chromium = await pin(chromePath);
  const runtime = await pin(runtimePath);
  return { serveModeB, worker, node: await pin(process.execPath), runtime, library, chromium };
}

// 源码版 Electron 没有打包资源。仅在本次隔离目录按已登记项目部署真实监督端。
export async function serveSmokeBrowser({ core, home, registration }) {
  const { readFileSync } = await import("node:fs");
  const { rm, rmdir } = await import("node:fs/promises");
  const { serveModeB, runtime, ...pins } = await browserInputs(core, false);
  const { projectId, workspace } = registration;
  const directory = join(home, "host");
  const generation = randomUUID();
  const scratch = await realpath(await mkdtemp("/tmp/ab-"));
  const deployment = join(directory, "browser-deployment.json");
  const permissions = join(directory, "browser-permissions.json");
  const principal = "local-desktop";
  const read = (name) => JSON.parse(readFileSync(join(directory, name), "utf8"));
  const stop = await serveModeB(join(directory, "browser-provider.sock"), {
    ...pins,
    runtime: runtime.path,
    generation,
    hostGeneration: () => read("auth-binding.json").identity.generation,
    controlPorts: () => [read("web-bind.json").port],
    principal,
    projectId,
    workspace,
    scratch,
  });
  const files = [];
  async function save(path, data) {
    await writeFile(path, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    files.push(path);
  }
  async function cleanup() {
    try {
      for (const path of files) await rm(path);
    } finally {
      assert(await stop());
      await rmdir(scratch);
    }
  }
  try {
    await save(permissions, {
      providerGeneration: generation,
      projects: { [projectId]: { [principal]: { view: true, browse: true, capture: true } } },
    });
    await save(deployment, { generation, projects: { [projectId]: workspace } });
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function browserCandidate({
  capabilities = [],
  fixture,
  electronCandidate,
  run,
  headed = false,
  persistent = false,
  audit = false,
  attach,
} = {}) {
  const interactive = !!attach || process.argv.includes("--ask-preset");
  const group = process.argv.includes("--commands")
    ? process.argv[process.argv.indexOf("--commands") + 1]
    : undefined;
  const traces = [];
  let snapshotId, button, latestFence;
  evidence.browserTools = traces;
  const { connect: connectLocal, createServer: listen } = await import("node:net");
  const { once } = await import("node:events");
  const { rename } = await import("node:fs/promises");
  const WS = createRequire(new URL("../clients/gui/app/package.json", import.meta.url))("ws");
  const dir = join(home, "host");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const generation = randomUUID();
  const projectId = "candidate";
  const principal = "local-desktop";
  const rect = { x: 0, y: 0, width: 100, height: 80 };
  const { readdir } = await import("node:fs/promises");
  const { serveModeB, worker, node, runtime, library, chromium } = await browserInputs(
    binary,
    headed,
  );
  evidence.browserArtifacts = {
    headed,
    worker: worker.sha256,
    chromium: chromium.sha256,
    runtime: runtime.sha256,
  };
  const scratch = await realpath(await mkdtemp("/tmp/ab-"));
  let clicks = 0,
    sensitive = false;
  let controlHits = 0,
    secondHits = 0,
    settled = 0;
  const control = createServer((_req, res) => {
    controlHits++;
    res.end();
  });
  control.on("upgrade", (_req, socket) => {
    controlHits++;
    socket.destroy();
  });
  control.listen(0, "127.0.0.1");
  await once(control, "listening");
  const blocked = "http://127.0.0.1:" + control.address().port;
  const second = createServer((req, res) => {
    secondHits++;
    if (req.url.startsWith("/public?")) {
      res.setHeader("Content-Type", "text/html");
      return res.end("<h1>DO_NOT_EXPOSE</h1>");
    }
    if (req.url === "/redirect") {
      res.writeHead(302, { Location: blocked + "/control" });
      return res.end();
    }
    if (req.url === "/settled") {
      settled++;
      return res.end();
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<title>Second site</title><script>
      new WebSocket("${blocked.replace("http:", "ws:")}/socket");
      window.open("${blocked}/popup");
      Promise.allSettled([fetch("${blocked}/direct"),fetch("/redirect")]).then(()=>fetch("/settled"))
    </script><iframe src="${blocked}/frame"></iframe><img src="${blocked}/image">`);
  });
  second.listen(0, "127.0.0.1");
  await once(second, "listening");
  const secondOrigin = "http://127.0.0.1:" + second.address().port;
  const site = createServer((req, res) => {
    if (attach) return attach.site(req, res);
    if (fixture?.(req, res)) return;
    if (nested?.site(req, res)) return;
    if (req.url === "/frame-parent") {
      res.setHeader("Content-Type", "text/html");
      return res.end(
        `<iframe src="${secondOrigin}/public?secret=DO_NOT_EXPOSE#fragment"></iframe>`,
      );
    }
    if (req.url === "/cross") {
      res.writeHead(302, { Location: secondOrigin + "/" });
      return res.end();
    }
    if (req.url === "/clicked") clicks++;
    res.setHeader("Content-Type", "text/html");
    res.end(
      req.url === "/"
        ? `<button style="position:absolute;top:0;left:0;width:100px;height:80px" onclick="fetch('/clicked')">Count</button>
      <script>setInterval(async()=>{if(await (await fetch('/guard')).text()==='on') {
      const field=document.createElement('input');field.type='password';document.body.append(field);field.remove();
      }},5)</script>`
        : sensitive
          ? "on"
          : "off",
    );
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = "http://127.0.0.1:" + site.address().port;
  const nested = group
    ? (await import("../clients/gui/scripts/browser-command-audit.mjs")).commandAudit(group, origin)
    : undefined;
  const pipe = join(dir, "worker.sock");
  let ticketUrl;
  const stop = await serveModeB(pipe, {
    hostGeneration: () => host.generation,
    runtime: runtime.path,
    ...(headed
      ? {
          headed: true,
          ephemeral: !persistent,
          displaySession: Object.fromEntries(
            ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XAUTHORITY"]
              .filter((key) => process.env[key])
              .map((key) => [key, process.env[key]]),
          ),
        }
      : {}),
    worker,
    chromium,
    node,
    library,
    scratch,
    workspace: join(root, projectId),
    generation,
    principal,
    controlPorts: () => [Number(new URL(ticketUrl).port), control.address().port],
    projectId,
  });
  let blockedFrames = 0;
  const calls = [];
  let releaseClick, releaseOpen, prepared;
  const provider = listen((socket) => {
    let bytes = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      bytes += chunk;
      if (!bytes.endsWith("\n")) return;
      const { id, fence, method, params, generation: received } = JSON.parse(bytes);
      assert.equal(received, generation);
      calls.push(method);
      const upstream = connectLocal(pipe);
      upstream.on("error", () => socket.destroy());
      upstream.write(bytes);
      let response = "";
      upstream.on("data", (part) => (response += part));
      upstream.on("end", async () => {
        // 关闭页面时在途帧可能只收到 EOF，保持传输失败语义，交由 Host 处理。
        if (!response) return socket.destroy();
        const { result } = JSON.parse(response);
        try {
          if (method === "areal/browser/prepare") {
            assert(!prepared);
            if (audit)
              console.log(
                "prepare",
                params.arguments.parameters.command?.method ?? params.arguments.operation,
                result.error ?? "ok",
              );
            assert(result.fingerprint && result.preparedActionId);
            assert(params.turnId && params.callId && params.hostGeneration && params.threadId);
            prepared = { params, fence, plan: result };
          }
          if (method === "item/tool/call") {
            const { browserApproval, ...original } = params;
            if (audit)
              console.log(
                "execute",
                params.arguments.parameters.command?.method ?? params.arguments.operation,
                result.error ?? "ok",
              );
            assert(!result.error, JSON.stringify([params.arguments.operation, result.error]));
            const command = params.arguments.parameters.command;
            const refused = command && nested?.inspect(command, result);
            if (!refused && result.success === false)
              assert.fail(result.contentItems?.[0]?.text ?? "Browser operation failed");
            latestFence = fence;
            if (audit && result.tabs?.next) browserModel.pageId = result.tabs.next.page.pageId;
            if (params.arguments.operation === "observe") {
              const observation = JSON.parse(result.contentItems[0].text);
              snapshotId = observation.observationId;
              button = observation.nodes.find(
                (n) => n.role === "button" && n.name === "Count",
              )?.ref;
              assert(snapshotId && button);
            }
            if (audit && params.arguments.operation === "capture")
              assert(result.bytes && result.captureId);
            if (audit && params.arguments.operation === "describe" && !browserApproval) {
              assert(!interactive);
              assert(result.success);
              traces.push({ operation: "describe", discoveryOnly: true });
              return socket.end(response);
            }
            assert.deepEqual({ params: original, fence, plan: browserApproval.plan }, prepared);
            prepared = undefined;
            if (audit) {
              const replay = connectLocal(pipe);
              replay.write(bytes);
              let repeated = "";
              for await (const chunk of replay) repeated += chunk;
              assert.deepEqual(JSON.parse(repeated).result, { error: "blocked" });
            }
            traces.push({
              operation: params.arguments.operation,
              command: command?.method,
              refused,
              turnId: params.turnId,
              callId: params.callId,
              hostGeneration: params.hostGeneration,
              fence,
              fingerprint: browserApproval.plan.fingerprint,
              replayRejected: audit || undefined,
            });
          }
          if (method === "frame" && result.blocked) blockedFrames++;
          const reply = () => socket.end(response);
          if (method === "browser.session.open" && calls.filter((m) => m === method).length === 1)
            releaseOpen = reply;
          else if (
            !attach &&
            method === "item/tool/call" &&
            (group === "tabs"
              ? params.arguments.parameters.command?.method === "closeSession"
              : params.arguments.operation === "act")
          ) {
            assert.equal(result.success, true);
            releaseClick = reply;
          } else reply();
        } catch (e) {
          modelFailure = e;
          socket.destroy();
        }
      });
    });
  });
  provider.listen(join(dir, "browser-provider.sock"));
  await once(provider, "listening");
  let ws, source;
  try {
    await writeFile(
      join(dir, "browser-candidate.json"),
      JSON.stringify({ generation, projectId, principal }),
      { mode: 0o600 },
    );
    const paths = {
      coreHome: join(root, "core"),
      profile: join(root, "profile"),
      legacyServiceHome: join(root, "prior"),
    };
    if (interactive) {
      for (const path of Object.values(paths)) await mkdir(path, { recursive: true, mode: 0o700 });
      const workspace = join(root, projectId);
      await mkdir(workspace);
      await seedHostPublication(home, paths, [
        { projectId, workspace, aliasId: "aaaaaaaaaaaaaaaaaaaaaaaa" },
      ]);
    }
    const identity = await startHost();
    const ticket = await host.request("web.ticket", {
      ownerNonce: host.hello.ownerNonce,
      origin: "areal-ui://app",
      expectedGeneration: host.generation,
    });
    ticketUrl = ticket.websocketUrl;
    ws = new WS(ticket.websocketUrl, { origin: ticket.origin, followRedirects: false });
    await once(ws, "open");
    const replies = new Map(),
      events = [];
    let frame;
    ws.on("message", (data, binary) => {
      if (binary) {
        frame = data;
        return;
      }
      const value = JSON.parse(data);
      if (value.id) replies.set(value.id, value);
      else events.push(value);
    });
    async function request(method, params, context, commandId) {
      const id = randomUUID();
      ws.send(JSON.stringify({ version: 1, id, method, params, context, commandId }));
      // 首次启动和重新建页都包括监督进程的 30 秒启动预算。先等 Host 的权威回执。
      return until(
        () => {
          assert.equal(ws.readyState, WS.OPEN, method + " disconnected");
          return replies.get(id);
        },
        method,
        method === "browser.session.open" ? 35000 : 15000,
      );
    }
    const hello = await request("hello", {
      protocolVersions: [1],
      capabilities: [
        "gui-read-v1",
        "gui-write-v1",
        "browserServiceV1",
        "browserFramesV1",
        ...capabilities,
      ],
      ticket: ticket.ticket,
      expectedGeneration: host.generation,
    });
    assert(hello.result.negotiatedCapabilities.includes("browserFramesV1"));
    const shell = new HostClient();
    await shell.connect(home);
    shell.close();
    browserModel = audit
      ? {
          audit: [
            () => ({ operation: "describe", parameters: {} }),
            (pageId) => ({
              operation: "openDocument",
              parameters: { pageId, path: join(root, projectId, "fixture.html") },
            }),
            (pageId) => ({ operation: "navigate", parameters: { pageId, url: origin + "/" } }),
            (pageId) => ({ operation: "newPage", parameters: { pageId, url: origin + "/" } }),
            (pageId) => ({ operation: "observe", parameters: { pageId } }),
            (pageId) => ({
              operation: "wait",
              parameters: {
                pageId,
                timeoutMs: 1000,
                condition: { kind: "documentReady", state: "complete" },
              },
            }),
            (pageId) => ({ operation: "diagnostics", parameters: { pageId, kind: "network" } }),
            (pageId) => ({
              operation: "command",
              parameters: { pageId, command: { method: "getState" } },
            }),
            (pageId) => ({ operation: "capture", parameters: { pageId, scope: "viewport" } }),
            (pageId) => ({
              operation: "runBatch",
              parameters: { pageId, snapshotId, steps: [{ operation: "wait", timeoutMs: 10 }] },
            }),
            (pageId) => ({
              operation: "act",
              parameters: { pageId, snapshotId, action: { kind: "click", ref: button } },
            }),
          ],
        }
      : {
          audit: [
            (pageId) => ({ operation: "observe", parameters: { pageId } }),
            (pageId) => ({
              operation: "act",
              parameters: { pageId, snapshotId, action: { kind: "click", ref: button } },
            }),
          ],
        };
    if (nested) {
      browserModel.audit = [...nested.tasks, ...browserModel.audit.slice(-1)];
      browserModel.audit.splice(-1, 0, (pageId) => ({
        operation: "observe",
        parameters: { pageId },
      }));
      if (group === "tabs")
        browserModel.audit.push((pageId) => ({
          operation: "command",
          parameters: { pageId, command: { method: "closeSession" } },
        }));
    }
    const expectedCalls = browserModel.audit.length;
    if (attach) browserModel = { sent: true };
    const project = await seed(
      projectId,
      Math.floor(Date.now() / 1000) + (interactive ? 600 : 5),
      interactive,
    );
    if (audit) await writeFile(join(root, projectId, "fixture.html"), "<h1>Bound document</h1>");
    const context = {
      projectId,
      serviceGeneration: project.service.generation,
      gatewayGeneration: host.generation,
      grantRevision: 0,
    };
    let threadId;
    if (interactive) {
      const { HostClient } = createRequire(
        new URL("../clients/gui/app/package.json", import.meta.url),
      )("@areal/client/node");
      source = new HostClient({ nativeDesktop: true });
      await source.connect(home);
      await source.request("host.shellSettings.read", { expectedGeneration: source.generation });
      const createId = randomUUID();
      const created = await request(
        "session.create",
        {
          requestId: createId,
          browserEnabled: true,
          options: { permissionPreset: "ask", maxModelRounds: 40 },
          model: { providerId: "fixture", modelId: "fixture" },
        },
        context,
        createId,
      );
      assert(!created.error, JSON.stringify(created.error));
      threadId = created.result.threadId;
      assert(threadId, JSON.stringify(Object.keys(created.result)));
      const sent = await request(
        "session.send",
        { threadId, expectedConfigRevision: 1, text: "HOST_SCHEDULE_candidate" },
        context,
        randomUUID(),
      );
      assert(!sent.error, JSON.stringify(sent.error));
    } else {
      await until(() => browserModel.ready, "scheduled browser model");
      threadId = (
        await until(async () => (await readTask(project)).runs[0], "scheduled browser thread")
      ).threadId;
    }
    const target = { projectId, serviceGeneration: project.service.generation, threadId };
    async function grant(intent, capture = true, overrides = {}) {
      const path = join(dir, "browser-grant.json");
      await writeFile(
        path + ".next",
        JSON.stringify({
          principal,
          target,
          providerGeneration: generation,
          hostGeneration: host.generation,
          view: true,
          browse: true,
          capture,
          ...overrides,
          intent,
        }),
        { mode: 0o600 },
      );
      await rename(path + ".next", path);
    }
    async function write(method, params, commandId = randomUUID(), overrides) {
      await grant({ method, params, commandId }, true, overrides);
      const response = await request(method, params, context, commandId);
      assert(!response.error, method + " " + JSON.stringify(response.error));
      (evidence.browserCommands ??= []).push({
        method,
        commandId,
        op: params.op,
        fence: params.fence,
        admission: response.result.admissionState,
        cleanup: response.result.state?.cleanupConfirmed,
        refusal: response.result.error?.code,
      });
      return response.result;
    }
    const open = {
      target,
      initialUrl: origin + (attach?.url ?? "/"),
      viewport: { width: 800, height: 600, scale: 1 },
    };
    const commandId = randomUUID();
    // 在监督端确认之前断开原 Unix 客户端，改从已认证的回环连接核对原回执。

    const { createInterface } = await import("node:readline");
    async function withLocal(operation) {
      const local = connectLocal(identity.socketPath);
      const lines = createInterface({ input: local })[Symbol.asyncIterator]();
      const sendLocal = (method, params) =>
        local.write(JSON.stringify({ version: 1, id: randomUUID(), method, params }) + "\n");
      try {
        sendLocal("hello", {
          protocolVersions: [1],
          capabilities: ["browserServiceV1", "nativeDesktopV2", ...capabilities],
          authToken: JSON.parse(await readFile(identity.authFile, "utf8")),
        });
        const greeting = JSON.parse((await lines.next()).value);
        assert(greeting.result.capabilities.includes("browserServiceV1"));
        assert(greeting.result.capabilities.includes("nativeDesktopV2"));
        assert(greeting.result.ownerNonce);
        await operation(sendLocal, async () => JSON.parse((await lines.next()).value));
      } finally {
        local.destroy();
      }
    }
    await withLocal(async (sendLocal) => {
      await grant({ method: "browser.session.open", params: open, commandId });
      sendLocal("browser.session.open", { ...open, context, commandId });
      await until(() => releaseOpen, "admitted open before lost reply", 30000);
    });
    releaseOpen();
    const opened = await until(
      async () => {
        const receipt = (await request("command.read", { commandId }, context)).result;
        return receipt?.browserResult;
      },
      "recover lost open response",
      5000,
    );
    assert.equal(opened.admissionState, "accepted");
    assert.deepEqual(await write("browser.session.open", open, commandId), opened);
    assert.equal(calls.filter((m) => m === "browser.session.open").length, 1);
    assert.equal(
      (
        await request(
          "browser.session.open",
          { ...open, initialUrl: "about:blank" },
          context,
          commandId,
        )
      ).error.code,
      "ID_CONFLICT",
    );
    let fence = opened.state.fence;
    const sub = { page: fence.page, frames: true };
    await grant(null, false);
    assert.equal(
      (await request("browser.session.subscribe", sub, context)).error.code,
      "FORBIDDEN",
    );
    await grant(null);
    assert.equal(
      (
        await request("browser.session.subscribe", sub, {
          ...context,
          gatewayGeneration: randomUUID(),
        })
      ).error.code,
      "STALE_GENERATION",
    );
    assert.equal(
      (
        await request(
          "browser.session.subscribe",
          { ...sub, page: { ...fence.page, providerGeneration: randomUUID() } },
          context,
        )
      ).error.code,
      "STALE_GENERATION",
    );
    assert.equal(
      (await request("browser.control.take", { fence, userIntent: true }, context, randomUUID()))
        .error.code,
      "FORBIDDEN",
    );
    const subscribed = await request("browser.session.subscribe", sub, context);
    await until(() => frame, "binary frame", 5000);
    const size = frame.readUInt32BE();
    const header = JSON.parse(frame.subarray(4, size + 4));
    assert.equal(frame.length, 4 + size + header.payloadBytes);
    assert.equal(header.streamId, subscribed.result.stream.streamId);
    assert.deepEqual(header.fence, fence);
    const observer = await connect(project.service.endpoint, project.service.authFile);
    coreClients.push(observer);
    if (attach) {
      const [profile] = await readdir(scratch);
      const flag = "--user-data-dir=" + join(scratch, profile, "profile/data");
      const owned = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
        .split("\n")
        .filter(
          (line) =>
            line.includes(flag) &&
            line.includes("--remote-debugging-pipe") &&
            !line.includes("--type="),
        );
      assert.equal(owned.length, 1);
      const inspect = async () => {
        browserModel = {
          pageId: fence.page.pageId,
          audit: [
            () => ({ operation: "describe", parameters: {} }),
            (pageId) => ({ operation: "observe", parameters: { pageId } }),
            (pageId) => ({
              operation: "act",
              parameters: { pageId, snapshotId, action: { kind: "click", ref: button } },
            }),
          ],
        };
        const sent = await request(
          "session.send",
          {
            threadId,
            expectedConfigRevision: 1,
            text: "HOST_SCHEDULE_candidate inspect current page",
          },
          context,
          randomUUID(),
        );
        assert(!sent.error, JSON.stringify(sent.error));
      };
      evidence.attach = await run({
        observer,
        threadId,
        inspect,
        until,
        events,
        write,
        fence,
        pid: Number.parseInt(owned[0], 10),
      });
      assert.equal(traces.length, 3);
      await observer.close();
      evidence.checks.push(
        "Headed attach, human draft and scroll, same target Core describe and observe",
      );
      return;
    }
    browserModel.pageId = fence.page.pageId;
    const responded = new Set();
    let approvedPlans = 0;
    let denied;
    await until(
      async () => {
        if (modelFailure) throw modelFailure;
        if (releaseClick) return true;
        const { data } = await observer.call("areal/interaction/list", { threadId });
        const approval = data.find((v) => v.kind === "approval" && v.status === "pending");
        if (approval && !responded.has(approval.requestId)) {
          responded.add(approval.requestId);
          const command = prepared?.params.arguments.parameters.command;
          const deny =
            (group === "input" &&
              command?.method === "playwright" &&
              command.action.selector === "#press") ||
            (group === "privacy" && command?.method === "handleDialog" && !denied);
          if (prepared) {
            assert.equal(approval.turnId, prepared.params.turnId);
            if (deny) {
              denied = {
                turnId: approval.turnId,
                callId: prepared.params.callId,
                command: command.method,
                position: traces.length,
              };
              evidence.denied = denied;
              prepared = undefined;
            } else approvedPlans++;
          }
          await observer.call("areal/interaction/respond", {
            threadId,
            turnId: approval.turnId,
            requestId: approval.requestId,
            decision: deny ? "deny" : "allowOnce",
            argumentsDigest: approval.argumentsDigest,
          });
        }
        return false;
      },
      "provider received approved click",
      nested ? 90000 : audit ? 30000 : 12000,
    );
    assert(responded.size, "Core requested explicit approval");
    await until(() => clicks === 1, "real DOM click", 5000);
    assert.equal(
      calls.filter((m) => m === "areal/browser/prepare").length,
      audit ? traces.filter((t) => !t.discoveryOnly).length + Number(!!denied) : 2,
    );
    assert.equal(approvedPlans, traces.filter((t) => !t.discoveryOnly).length);
    assert.equal(traces.filter((t) => t.operation === "act").length, 1);
    if (audit) {
      fence = latestFence;
      releaseClick();
      const settled = await until(
        async () => {
          const { thread } = await observer.call("thread/read", { threadId, includeTurns: true });
          const last = thread.turns.at(-1);
          if (last?.status === "failed")
            throw Error(
              JSON.stringify([last.error, last.items.map((i) => [i.type, i.execution?.outcome])]),
            );
          return last?.status === "completed" && last;
        },
        "Core completed audit turn",
        15000,
      );
      const items = settled.items.filter(
        (i) => i.type === "dynamicToolCall" && i.tool === "browser_v1",
      );
      if (group === "input" || group === "privacy") {
        assert(denied && !traces.some((t) => t.callId === denied.callId));
        const [refused] = items.splice(denied.position, 1);
        assert.notEqual(refused.execution?.outcome, "succeeded");
      }
      assert.equal(items.length, traces.length);
      assert.deepEqual(
        items.map((i) => i.execution?.outcome),
        traces.map((t) => (t.refused ? "failed" : "succeeded")),
      );
      evidence.approvals = { approvedPlans, total: responded.size };
    }
    if (nested) {
      evidence.commands = nested.verify();
      const { access } = await import("node:fs/promises");
      await assert.rejects(access(join(root, projectId, "automation", "refused.webm")), {
        code: "ENOENT",
      });
    }
    if (group === "tabs") {
      const receipt = await until(
        () => events.findLast((e) => e.params.state?.owner === "human")?.params.state,
        "closeSession hands control to human",
        5000,
      );
      assert.equal(
        (await write("browser.close", { fence: receipt.fence, userIntent: true, scope: "session" }))
          .state.cleanupConfirmed,
        true,
      );
      await observer.close();
      evidence.checks.push("Core approved tab and workspace commands");
      return;
    }
    const take = randomUUID();
    assert.equal(
      (await write("browser.control.take", { fence, userIntent: true }, take)).admissionState,
      audit ? "accepted" : "pending",
    );
    if (!audit) {
      assert(!calls.includes("browser.control.take"));
      releaseClick();
    }
    const human = await until(
      async () => {
        const receipt = (await request("command.read", { commandId: take }, context)).result;
        return receipt.admissionState === "accepted" && receipt.browserResult.state;
      },
      "drained takeover",
      5000,
    );
    assert.equal(human.owner, "human");
    assert.equal(clicks, 1);
    assert.equal(
      calls.filter((method) => method === "item/tool/call").length,
      expectedCalls - Number(!!denied),
    );
    if (audit) {
      assert.equal(
        new Set(traces.filter((t) => !t.discoveryOnly).map((t) => t.callId)).size,
        traces.filter((t) => !t.discoveryOnly).length,
      );
      assert.equal(
        (await write("browser.close", { fence: human.fence, userIntent: true, scope: "session" }))
          .state.cleanupConfirmed,
        true,
      );
      await observer.close();
      evidence.checks.push("Core browser tool audit");
      return;
    }
    evidence.checks.push(
      `${headed ? "headed Chromium" : "headless shell"}: same Core turn, call, host generation, plan and fence, exactly one site click`,
    );
    if (run) {
      const revoke = async () => {
        const { rm } = await import("node:fs/promises");
        await rm(join(dir, "browser-grant.json"), { force: true });
      };
      await run({
        request,
        write,
        grant,
        revoke,
        withLocal,
        until,
        hello: hello.result,
        human,
        open,
        target,
        context,
        generation,
        project,
        root,
        origin,
        secondOrigin,
        events,
        calls,
        subscription: subscribed.result,
        connected: () => ws.readyState === WS.OPEN,
        frame: () => frame,
        setSensitive: (value) => {
          sensitive = value;
        },
      });
      evidence.checks.push("browser candidate extension");
      return;
    }
    assert.equal(
      (await request("browser.capture", { fence, mode: "viewport" }, context, randomUUID())).error
        .code,
      "STALE_EPOCH",
    );
    assert(events.some((e) => e.params.state?.owner === "transferring"));
    assert.equal(human.fence.controlEpoch, fence.controlEpoch + 1);
    sensitive = true;
    await until(() => blockedFrames >= 2, "transient sensitive frames", 5000);
    frame = undefined;
    const blocked = await write("browser.capture", { fence: human.fence, mode: "viewport" });
    assert.equal(blocked.error?.code, "CAPTURE_BLOCKED");
    assert(!blocked.mediaRef && !blocked.captureId);
    const before = blockedFrames;
    await until(() => blockedFrames > before, "no late JPEG", 5000);
    assert.equal(frame, undefined);
    sensitive = false;
    await until(() => frame, "safe frames resume", 5000);
    const capture = await write("browser.capture", { fence: human.fence, mode: "viewport" });
    assert.match(capture.mediaRef, /^areal:\/\/blob\/[a-f0-9]{64}$/);
    const pick = await write("browser.select", {
      fence: human.fence,
      op: "pick",
      captureId: capture.captureId,
      point: { x: 20, y: 20 },
    });
    const check = await request(
      "browser.check",
      { fence: human.fence, selectionId: pick.selectionId },
      context,
    );
    assert.deepEqual(check.result.rect, rect);
    const release = await write("browser.control.release", {
      fence: human.fence,
      userIntent: true,
    });
    // 重试原接管只能读取旧回执，不能再次派发，也不能让旧纪元恢复截图权限。
    const duplicate = await request(
      "browser.control.take",
      { fence, userIntent: true },
      context,
      take,
    );
    assert.deepEqual(duplicate.result?.state, human);
    assert.equal(calls.filter((m) => m === "browser.control.take").length, 1);
    const stale = await request(
      "browser.capture",
      { fence: human.fence, mode: "viewport" },
      context,
      randomUUID(),
    );
    assert.equal(stale.error?.code, "STALE_EPOCH");
    assert(!stale.result);
    evidence.checks.push(
      "Duplicate takeover returned its original receipt once and stale capture was refused",
    );
    const closed = await write("browser.close", {
      fence: release.state.fence,
      userIntent: true,
      scope: "session",
    });
    assert.equal(closed.state.cleanupConfirmed, true);
    await until(
      () => events.some((event) => event.params.state?.cleanupConfirmed),
      "confirmed close notification",
    );
    assert.equal(calls.filter((m) => m === "item/tool/call").length, 2);
    assert.deepEqual(
      traces.map((t) => t.operation),
      ["observe", "act"],
    );
    assert.equal(clicks, 1);
    assert.deepEqual(await readdir(scratch), []);
    await observer.close();
    const reopened = await write("browser.session.open", open);
    const next = await request(
      "browser.session.subscribe",
      { page: reopened.state.fence.page, frames: true },
      context,
    );
    assert(next.result.stream);
    const revoked = once(ws, "close", { signal: AbortSignal.timeout(5000) });
    await grant(null, false);
    await revoked;
    assert.equal(ws.readyState, WS.CLOSED);
    await withLocal(async (sendLocal, receive) => {
      const params = { fence: reopened.state.fence, userIntent: true, scope: "page" };
      const commandId = randomUUID();
      await grant({ method: "browser.close", params, commandId });
      sendLocal("browser.session.subscribe", { page: params.fence.page, frames: true, context });
      assert.equal((await receive()).error.code, "FORBIDDEN");
      sendLocal("browser.close", { ...params, commandId, context });
      assert.equal((await receive()).result.state.cleanupConfirmed, true);
    });
    evidence.checks.push(
      "Lost Unix response recovered on loopback, forged intent and stale generations rejected, pixel revocation disconnected the stream",
    );
    await until(
      async () => (await readTask(project)).runs[0].status === "completed",
      "candidate run settles",
    );
    if (electronCandidate) {
      const isolated = join(root, "electron");
      await mkdir(isolated);
      let standbyEpoch = 0;
      await electronCandidate({
        root: isolated,
        standby: async () => {
          const id = randomUUID();
          const fence = {
            workspaceId: projectId,
            serviceGeneration: context.serviceGeneration,
            providerGeneration: generation,
            standbyEpoch: ++standbyEpoch,
          };
          const stream = connectLocal(pipe);
          stream.setTimeout(30000, () => stream.destroy(Error("standby timeout")));
          stream.write(
            JSON.stringify({ generation, method: "standby.prepare", fence, params: {}, id }) + "\n",
          );
          let data = "";
          for await (const chunk of stream) data += chunk;
          const reply = JSON.parse(data);
          assert.equal(reply.id, id);
          assert.deepEqual(reply.fence, fence);
          assert.equal(reply.result.confirmed, true);
        },
        checkNetwork: async () => {
          await until(() => settled > 0, "cross-site subresources settled");
          assert(secondHits >= 3);
          assert.equal(controlHits, 0);
          evidence.checks.push(
            "Cross-origin navigation and redirect settled with zero control endpoint hits",
          );
        },
        target,
        grant,
        origin,
        calls,
        bootstrap: () =>
          host.request("web.ticket", {
            ownerNonce: host.hello.ownerNonce,
            origin: "areal-ui://app",
            expectedGeneration: host.generation,
          }),
      });
      evidence.checks.push(
        "Electron Host preview rendered real JPEG, took control, captured, picked, checked, cancelled, returned, hid and closed",
      );
    }
    await withLocal(async (sendLocal, receive) => {
      // 崩溃注入只允许命中本次打开的浏览器。先确认上一轮已释放，再核对原命令回执。
      assert.deepEqual(await readdir(scratch), [], "previous browser profile released");
      const commandId = randomUUID();
      await grant({ method: "browser.session.open", params: open, commandId });
      sendLocal("browser.session.open", { ...open, context, commandId });
      const { result, error } = await receive();
      assert(!error, "browser.session.open: " + error?.code);
      assert.equal(result.commandId, commandId);
      assert.equal(result.admissionState, "accepted", result.error?.code);
      assert.equal(result.state.phase, "ready");
      assert.deepEqual(result.state.fence.page.target, target);
      assert.equal(result.state.fence.page.providerGeneration, generation);
      const profiles = await readdir(scratch);
      assert.equal(profiles.length, 1, "one live browser profile for the accepted command");
      const [profile] = profiles;
      const flag = "--user-data-dir=" + join(scratch, profile, "profile/data");
      const owned = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
        .split("\n")
        .filter(
          (line) =>
            line.includes(flag) &&
            line.includes("--remote-debugging-pipe") &&
            !line.includes("--type="),
        );
      assert.equal(owned.length, 1);
      process.kill(Number.parseInt(owned[0], 10), "SIGKILL");
      await until(
        async () => !(await readdir(scratch)).length,
        "crashed Chromium reclaimed",
        10000,
      );
      const params = { fence: result.state.fence, userIntent: true, scope: "page" };
      const closeId = randomUUID();
      await grant({ method: "browser.close", params, commandId: closeId });
      sendLocal("browser.close", { ...params, context, commandId: closeId });
      assert.equal((await receive()).result.state.cleanupConfirmed, true);
      evidence.checks.push(
        "Chromium crash reclaimed the owned profile before cleanup confirmation",
      );
    });
    const runner = await connect(project.service.endpoint, project.service.authFile);
    coreClients.push(runner);
    const runAgain = async (count) => {
      const task = await readTask(project);
      await runner.call("areal/task/runNow", {
        requestId: randomUUID(),
        taskId: task.id,
        expectedRevision: task.revision,
      });
      await until(
        async () => (await readTask(project)).runs[count - 1]?.status === "completed",
        "candidate run " + count,
      );
    };
    browserModel = {
      sent: true,
      disconnect: () => {
        provider.close();
        void stop();
      },
      tools: [],
    };
    await runAgain(2);
    assert(browserModel.tools.length > 1);
    await until(() => !provider.listening, "provider down");
    await new Promise((done) => setTimeout(done, 500));
    browserModel.tools = [];
    await runAgain(3);
    assert(
      browserModel.tools.length > 0 &&
        browserModel.tools.every((t) => !t.includes("browser_v1") && !t.includes("computer_v1")),
    );
    await runner.close();
    evidence.checks.push(
      "Shell disconnected before scheduled browser click; provider loss during second Run preserves progress and removes browser and computer on third",
    );
    await stopHost();
    evidence.checks.push(
      "Host provider runs one approved click, drains takeover, streams JPEG, stores ThreadBlob, verifies selection and cleanup without Main",
    );
  } finally {
    releaseClick?.();
    ws?.terminate();
    source?.close();
    const { rm } = await import("node:fs/promises");
    await rm(join(dir, "browser-candidate.json"), { force: true });
    await rm(join(dir, "browser-grant.json"), { force: true });
    if (provider.listening) provider.close();
    assert(await stop());
    for (const server of [control, second]) {
      server.closeAllConnections();
      server.close();
    }
    site.closeAllConnections();
    site.close();
    if (persistent) {
      assert(
        !execFileSync("ps", ["-axo", "command="], { encoding: "utf8" })
          .split("\n")
          .some((line) => line.includes("--user-data-dir=" + scratch + "/")),
      );
      await rm(scratch, { recursive: true });
    } else await (await import("node:fs/promises")).rmdir(scratch);
    const remaining = await readdir(dir);
    assert(!remaining.includes("browser-provider.sock") && !remaining.includes("worker.sock"));
  }
}
async function otherSchedules() {
  const firstHost = await startHost();
  const due = Math.floor(Date.now() / 1000) + 60;
  const missedAt = due - 12;
  const active = await seed("scheduled", due);
  const paused = await seed("paused", due, true);
  const suppressed = await seed("suppressed", due);
  const managed = await seed("managed", due, false, true);
  const offline = await seed("offline", missedAt);
  const stop = await host.stopProject(
    randomUUID(),
    suppressed.registration.projectId,
    suppressed.service.generation,
    "ifIdle",
  );
  assert.equal(stop.state, "completed");
  assert.equal((await status("suppressed")).scheduleActivationSuppressed, true);
  assert(Date.now() < due * 1000, "all owners stop before the scheduled occurrence");
  assert.equal(firstHost.generation, host.generation);
  process.kill(firstHost.pid, "SIGKILL");
  host.close();
  await waitExit(firstHost.pid);
  evidence.cleanup.push({ pid: firstHost.pid, signal: "SIGKILL" });
  assert(Date.now() < missedAt * 1000, "Host exited before offline occurrence");
  await until(() => Date.now() >= (missedAt + 1) * 1000, "offline window elapsed");
  const restarted = await startHost();
  assert.notEqual(restarted.generation, firstHost.generation);
  assert.equal(restarted.hostId, evidence.hosts[0].hostId);
  await until(
    async () => (await status("scheduled"))?.state === "ready",
    "headless owner activation",
  );
  assert.equal((await status("suppressed")).scheduleActivationSuppressed, true);
  assert.notEqual((await status("suppressed")).state, "ready");
  assert.notEqual((await status("paused")).state, "ready");
  evidence.checks.push("Host startup activates enabled published task without any GUI process");
  const completed = await until(async () => {
    const task = await readTask(active);
    return task.runCount === 1 && task.runs[0]?.status === "completed" && task;
  }, "headless scheduled Run completes");
  assert.equal(completed.runs[0].scheduledAt, due);
  const skipped = await until(async () => {
    const task = await readTask(offline);
    return task.lastTriggerDecision?.outcome?.kind === "missedWindow" && task;
  }, "offline one-shot persisted as missed");
  assert.equal(skipped.runCount, 0);
  assert.equal(skipped.nextRunAt, null);
  assert.equal(skipped.lastTriggerDecision.originalScheduledAt, missedAt);
  evidence.checks.push("offline window skipped and next online occurrence fired");
  assert.equal((await readTask(paused)).runCount, 0);
  assert.equal((await readTask(suppressed)).runCount, 0);
  assert.notEqual((await status("paused")).state, "ready");
  evidence.checks.push(
    "one due occurrence completes once; paused and explicitly stopped projects stay dormant",
  );
  const managedTask = await until(
    async () => {
      const task = await readTask(managed);
      return task.runCount === 1 && task.runs[0]?.status === "completed" && task;
    },
    "managed schedule prepares its profile after a controlled Core restart",
    120000,
  );
  const firstManagedService = (await status("managed")).service;
  const firstManagedClient = await connect(
    firstManagedService.endpoint,
    firstManagedService.authFile,
  );
  coreClients.push(firstManagedClient);
  const firstManagedThread = await firstManagedClient.call("thread/read", {
    threadId: managedTask.runs[0].threadId,
    includeTurns: false,
  });
  const firstProfile = firstManagedThread.thread.desktop.configuration.profile;
  assert.ok(linkedSkillRead, "scheduled agent reads the linked skill through its tool");
  const scheduledSkills = (
    await firstManagedClient.call("areal/skill/list", { threadId: managedTask.runs[0].threadId })
  ).data;
  const linkedSkill = scheduledSkills.find((skill) => skill.id === "linked-skill");
  assert.ok(linkedSkill, "scheduled thread receives the linked user skill");
  const linkedContent = await firstManagedClient.call("areal/skill/read", {
    threadId: managedTask.runs[0].threadId,
    skill: { id: linkedSkill.id, revision: linkedSkill.revision },
    resource: "SKILL.md",
  });
  assert.match(linkedContent.text, /Linked schedule instructions/);
  evidence.checks.push(
    "scheduled thread lists and reads a user skill linked outside its discovery root",
  );
  assert.equal(managedTask.runs[0].scheduledAt, due);
  assert.match(firstProfile.revision, /^resources-/);
  await writeFile(
    join(managed.registration.workspace, ".agents", "skills", "scheduled-skill", "SKILL.md"),
    "---\nname: Scheduled skill\ndescription: Second\n---\n",
  );
  const manualRun = await firstManagedClient.call("areal/task/runNow", {
    requestId: randomUUID(),
    taskId: managedTask.id,
    expectedRevision: managedTask.revision,
  });
  const secondManagedTask = await until(
    async () => {
      const task = await readTask(managed);
      return task.runCount === 2 && task.runs[1]?.status === "completed" && task;
    },
    "changed managed resources prepare the second Run exactly once",
    120000,
  );
  const secondManagedService = (await status("managed")).service;
  assert.equal(secondManagedTask.runs[1].id, manualRun.runId);
  assert.notEqual(secondManagedService.generation, firstManagedService.generation);
  const secondManagedClient = await connect(
    secondManagedService.endpoint,
    secondManagedService.authFile,
  );
  coreClients.push(secondManagedClient);
  const secondManagedThread = await secondManagedClient.call("thread/read", {
    threadId: secondManagedTask.runs[1].threadId,
    includeTurns: false,
  });
  assert.notEqual(
    secondManagedThread.thread.desktop.configuration.profile.revision,
    firstProfile.revision,
  );
  evidence.checks.push(
    "managed resource changes restart Core and select a fresh profile without duplicating Runs",
  );
  const ordinary = await host.ensureProject(randomUUID(), "suppressed");
  assert.equal(ordinary.project.state, "ready");
  assert.equal((await status("suppressed")).scheduleActivationSuppressed, true);
  assert.equal((await readTask(suppressed)).runCount, 0);
  evidence.checks.push(
    "ordinary project activation succeeds without resuming suppressed schedules",
  );
  const resumed = await host.request("project.ensure", {
    requestId: randomUUID(),
    expectedGeneration: host.generation,
    projectId: "suppressed",
    noAutoRestart: true,
    resumeScheduling: true,
  });
  assert.equal(resumed.project.state, "ready");
  assert.equal((await status("suppressed")).scheduleActivationSuppressed, false);
  evidence.checks.push("only explicit resumeScheduling clears Host suppression");
  await until(async () => {
    const task = await readTask(suppressed);
    return task.runCount === 1 && task.runs[0]?.status === "completed";
  }, "resumed owner coalesces the missed occurrence");
  const desktop = await seed("desktop", Math.floor(Date.now() / 1000) + 10);
  desktopProvider = await connect(desktop.service.endpoint, desktop.service.authFile);
  coreClients.push(desktopProvider);
  await desktopProvider.call("areal/task/tools/ready", {
    bundles: ["areal.browser.v1"],
  });
  const desktopTask = await until(async () => {
    const task = await readTask(desktop);
    return task.runCount === 1 && task.runs[0]?.status === "completed" && task;
  }, "scheduled Run continues after its separate desktop provider disconnects");
  assert(desktopModelTools.length > 1, "same Run makes model progress after provider disconnect");
  assert.equal((await status("desktop")).service.generation, desktop.service.generation);
  assert.equal((await host.status()).generation, restarted.generation);
  const withoutDesktop = await connect(desktop.service.endpoint, desktop.service.authFile);
  coreClients.push(withoutDesktop);
  const beforeHeadless = desktopModelTools.length;
  await withoutDesktop.call("areal/task/runNow", {
    requestId: randomUUID(),
    taskId: desktopTask.id,
    expectedRevision: desktopTask.revision,
  });
  await until(async () => {
    const task = await readTask(desktop);
    return task.runCount === 2 && task.runs[1]?.status === "completed";
  }, "next Run completes without a desktop provider");
  const headlessTools = desktopModelTools.slice(beforeHeadless);
  assert(headlessTools.length > 0);
  assert(
    headlessTools.every((tools) => !tools.includes("browser_v1") && !tools.includes("computer_v1")),
    "headless Run never advertises unavailable desktop tools",
  );
  evidence.checks.push(
    "online schedules receive Browser; desktop disconnect preserves Run and generations; next Run omits desktop tools",
  );
  evidence.desktopModelTools = desktopModelTools;
  await until(async () => {
    const activity = await host.activity();
    return activity.complete && activity.projects.every((project) => project.idleAllowed);
  }, "all scheduled execution settles");
  await stopHost();
  assert.equal(hash(await readFile(binary)), evidence.binarySha256, "fixed binary unchanged");
  assert(evidence.modelRequests.length > 0, "real Core used local deterministic model");
}
async function cutover() {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const { access, chmod } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  const { DatabaseSync } = await import("node:sqlite");
  const {
    connectNativeParent,
  } = require("../clients/gui/app/src/core/generated/native-parent.cjs");
  const { readShellPreferences } = require("../clients/gui/app/src/core/generated/shell-prefs.cjs");
  const WS = createRequire(new URL("../clients/gui/app/package.json", import.meta.url))("ws");
  const profile = join(root, "old-profile"),
    coreHome = join(profile, "areal-core");
  const shell = join(root, "electron"),
    workspace = join(root, "checkout"),
    aliasId = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const projectId = "upgraded",
    dataDir = join(coreHome, aliasId, "state"),
    scratch = join(coreHome, aliasId, "scratch");
  Object.assign(process.env, {
    HOME: user,
    AREAL_HARNESS_HOME: home,
    AREAL_HARNESS_SERVICE_HOME: home,
    AREAL_GUI_USER_DATA: profile,
    AREAL_CORE_HOME: coreHome,
    AREAL_CORE_USER_HOME: user,
  });
  for (const path of [
    workspace,
    coreHome,
    scratch,
    dataDir,
    shell,
    join(home, "host", "launch", hash(projectId)),
  ])
    await mkdir(path, { recursive: true, mode: 0o700 });
  const save = (path, value) => writeFile(path, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  // 从未登记的非空根须明确选择，不能把“没有导入记录”视为空安装。
  const unknownProfile = join(root, "unpublished");
  const unknownRoot = join(unknownProfile, "areal-core");
  const unknownHome = join(root, "unpublished-host");
  await mkdir(unknownRoot, { recursive: true, mode: 0o700 });
  await mkdir(unknownHome, { mode: 0o700 });
  const library = { settings: { hardwareAcceleration: false } };
  await save(join(unknownRoot, "library.json"), library);
  const run = (...args) =>
    execFileSync(binary, ["host", ...args], {
      encoding: "utf8",
      stdio: "pipe",
      timeout: 20000,
      env: {
        ...process.env,
        AREAL_HARNESS_HOME: unknownHome,
        AREAL_HARNESS_SERVICE_HOME: unknownHome,
        AREAL_GUI_USER_DATA: unknownProfile,
        AREAL_CORE_HOME: unknownRoot,
      },
    });
  assert.throws(
    () => run("run", "--managed"),
    (error) => error.status !== 0 && error.signal === null && /migrationPending/.test(error.stderr),
  );
  await assert.rejects(access(join(unknownHome, "host/cutover-v2.json")), { code: "ENOENT" });
  const inventory = JSON.parse(run("cutover-workbench", "--list", "--json"));
  assert.equal(inventory.selectionRequired, true);
  assert.equal(inventory.sources.length, 1);
  assert.equal(inventory.sources[0].id, null);
  assert.equal(inventory.sources[0].root, unknownRoot);
  const selected = JSON.parse(
    run("cutover-workbench", "--source", unknownRoot, "--confirm", "--json"),
  );
  assert.equal(selected.phase, "committed");
  assert.deepEqual(
    JSON.parse(await readFile(join(unknownHome, "workbench/native/library.json"))),
    library,
  );
  evidence.checks.push(
    "Zero-import root blocked as migrationPending, then selected and committed offline",
  );
  await seedHostPublication(home, { coreHome, profile, legacyServiceHome: join(root, "prior") }, [
    { projectId, workspace, aliasId },
  ]);
  // 旧 GUI 别名也是另一个 CLI 项目的规范 ID。子工作树的逻辑父项仅由旧别名确定。
  const twin = join(root, "external-store"),
    childId = "c".repeat(24),
    checkout = join(root, "child-checkout");
  const childStore = join(coreHome, childId, "state"),
    creation = randomUUID();
  for (const path of [
    twin,
    checkout,
    childStore,
    join(coreHome, "worktree-requests"),
    join(home, "host/projects"),
  ])
    await mkdir(path, { recursive: true, mode: 0o700 });
  await save(join(home, "host/projects", hash(aliasId) + ".json"), {
    projectId: aliasId,
    workspace,
    dataDir: twin,
    source: { kind: "cli" },
    defaultBinding: false,
  });
  await save(join(twin, "service-workspace"), workspace);
  await save(join(childStore, "service-workspace"), checkout);
  await save(join(coreHome, "projects.json"), [
    { id: aliasId, root: workspace },
    { id: childId, root: checkout, logicalProjectId: aliasId, worktreeRequestId: creation },
  ]);
  await save(join(coreHome, "worktree-requests", creation + ".json"), {
    requestId: creation,
    projectId: aliasId,
    executionProjectId: childId,
    state: "ready",
    threadId: "child",
    record: { directory: checkout, branch: "child", base: "main", target: checkout },
  });
  const blob = Buffer.from("child store " + randomUUID());
  await writeFile(join(childStore, "fixture.blob"), blob, { mode: 0o600, flag: "wx" });
  await save(join(coreHome, "library.json"), {
    settings: {
      hardwareAcceleration: false,
      httpProxy: "http://proxy.invalid:3128",
      httpProxyNoProxy: "localhost,127.0.0.1",
    },
  });
  const upgraded = readShellPreferences(profile, home);
  assert.equal(upgraded.hardwareAcceleration, false);
  assert.equal(upgraded.httpProxy, "http://proxy.invalid:3128");
  const launch = {
    workspace,
    cwd: workspace,
    configHome: user,
    homedir: user,
    configPath,
    environment: { PATH: process.env.PATH, NO_PROXY: "127.0.0.1,localhost,::1" },
    credentialNames: [],
    options: {
      workspace,
      data_dir: dataDir,
      scratch,
      allow_write: true,
      allow_network: false,
      allow_concurrent_writes: false,
      read_only_path: [],
      task_credential_command: [],
      no_deployment_mcp: false,
      sandbox_profile: "native",
    },
  };
  await save(join(home, "host", "launch", hash(projectId), "inputs.json"), launch);
  const at = Math.floor(Date.now() / 1000) + 60;
  const task = {
    id: randomUUID(),
    revision: 1,
    channelSequence: 0,
    owner: "owner",
    mode: "scheduled",
    interactionMode: "interactive",
    objective: "HOST_SCHEDULE_upgraded",
    threadId: null,
    schedule: { at },
    nextRunAt: at,
    paused: false,
    cancelled: false,
    tokenBudget: 100000,
    maxTurns: null,
    maxActiveSeconds: null,
    runs: [],
    messages: [],
  };
  await mkdir(join(dataDir, "desktop"), { mode: 0o700 });
  await save(join(dataDir, "service-workspace"), workspace);
  await save(join(dataDir, "desktop/task-mode.json"), {
    version: 3,
    tasks: { [task.id]: task },
    receipts: [],
  });
  async function seedThread(store, tools) {
    const ready = join(root, "ready-" + randomUUID());
    const child = spawn(
      binary,
      [
        "app-server",
        "--config",
        configPath,
        "--listen",
        "127.0.0.1:0",
        "--data-dir",
        store,
        "--ready-file",
        ready,
        "--runtime",
        join(dirname(binary), "areal-runtime"),
        "--workspace",
        workspace,
        "--allow-write",
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    );

    try {
      const endpoint = await until(async () => {
        assert.equal(child.exitCode, null);
        assert.equal(child.signalCode, null);
        return readFile(ready, "utf8").catch(() => null);
      }, "seed Core");
      const core = await connect(endpoint, join(store, "security", "auth.json"));
      coreClients.push(core);
      const { thread } = await core.call("areal/thread/start", {
        requestId: randomUUID(),
        cwd: workspace,
        dynamicTools: tools,
      });
      await core.close();
      return thread;
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exit = once(child, "exit");
        child.kill("SIGTERM");
        await exit;
      }
    }
  }
  const original = await seedThread(dataDir, [
    {
      name: "browser_v1",
      description:
        "Inspect and navigate authorized pages in this desktop thread. Call describe first; page changes require Core approval.",
      inputSchema: {
        type: "object",
        properties: { operation: { type: "string" }, parameters: { type: "object" } },
        required: ["operation", "parameters"],
        additionalProperties: false,
      },
    },
  ]);
  assert.equal(original.dynamicTools[0].name, "browser_v1");
  const threadId = original.id;
  const twinThreadId = (await seedThread(twin, [])).id;
  assert.notEqual(threadId, twinThreadId);
  const twinHistory = await readFile(join(twin, twinThreadId + ".json"));
  const originalDigest = hash(await readFile(join(dataDir, threadId + ".json")));
  const first = await startHost();
  const marker = JSON.parse(await readFile(join(home, "host/cutover-v2.json"), "utf8"));
  assert.equal(marker.phase, "committed");
  assert.equal(marker.deletionEligible, true);
  assert.equal(marker.source.profile, profile);
  assert.equal(marker.source.root, coreHome);
  const registration = (await host.listProjects()).projects.find((r) => r.projectId === projectId);
  assert.equal(registration.dataDir, join(home, "projects", hash(projectId), "state"));
  const verifyStores = async () => {
    const { projects } = await host.listProjects();
    const twinRow = projects.find((row) => row.projectId === aliasId);
    const childRow = projects.find((row) => row.workspace === checkout);
    assert.equal(twinRow.dataDir, twin);
    assert.equal(twinRow.defaultBinding, false);
    assert.equal(childRow.dataDir, join(home, "projects", hash(childRow.projectId), "state"));
    assert.equal(hash(await readFile(join(childRow.dataDir, "fixture.blob"))), hash(blob));
    assert.equal(hash(await readFile(join(twin, twinThreadId + ".json"))), hash(twinHistory));
    await assert.rejects(access(join(twin, threadId + ".json")), { code: "ENOENT" });
    await assert.rejects(access(join(registration.dataDir, twinThreadId + ".json")), {
      code: "ENOENT",
    });
    const link = JSON.parse(
      await readFile(join(home, "workbench/native/worktree-requests", creation + ".json")),
    );
    assert.equal(link.projectId, projectId);
    assert.equal(link.executionProjectId, childRow.projectId);
  };
  await verifyStores();
  assert.equal(
    hash(await readFile(join(registration.dataDir, threadId + ".json"))),
    originalDigest,
  );
  const openShell = async () => {
    const client = new HostClient({ nativeDesktop: true });
    await client.connect(home);
    return connectNativeParent({ client, profile: shell, onClosed() {}, onNetworkSettings() {} });
  };
  await chmod(coreHome, 0o500);
  const db = new DatabaseSync(join(home, "host/schedules.db"), { readOnly: true });
  try {
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM scheduled_tasks WHERE task_id=?").get(task.id).n,
      1,
    );
  } finally {
    db.close();
  }
  const beforeReady = readShellPreferences(shell, home);
  assert.equal(beforeReady.hardwareAcceleration, false);
  assert.equal(beforeReady.httpProxy, "http://proxy.invalid:3128");
  assert.equal(beforeReady.httpProxyNoProxy, "localhost,127.0.0.1");
  const parent = await openShell();
  assert.equal(readShellPreferences(shell).hardwareAcceleration, false);
  assert.equal(readShellPreferences(shell).httpProxy, "http://proxy.invalid:3128");
  for (const [key, value] of [
    ["hardwareAcceleration", true],
    ["httpProxy", "http://changed.invalid:8118"],
  ]) {
    const result = await host.request("library.command", {
      expectedGeneration: host.generation,
      commandId: randomUUID(),
      operation: "settings",
      key,
      value,
    });
    assert.equal(result.submissionUnknown, false);
    await until(() => readShellPreferences(shell)[key] === value, "shell settings event");
  }
  parent.close();
  await stopHost();
  await chmod(coreHome, 0o700);
  assert.equal(await realpath(profile), join(root, "old-profile"));
  assert.equal(dirname(profile), root);
  execFileSync("rm", ["-rf", "--", profile]);
  const absent = () => assert.rejects(access(profile), { code: "ENOENT" });
  await absent();
  evidence.checks.push(
    "External CLI twin, worktree child, original browser thread, future slot, read-only source, native settings and verified profile removal",
  );
  const generations = new Set([first.generation]);
  for (let round = 0; round < 2; round++) {
    const prefs = readShellPreferences(shell);
    assert.equal(prefs.hardwareAcceleration, true);
    assert.equal(prefs.httpProxy, "http://changed.invalid:8118");
    const restarted = await startHost();
    assert.equal(restarted.hostId, first.hostId);
    generations.add(restarted.generation);
    await verifyStores();
    const newParent = await openShell();
    assert.equal(readShellPreferences(shell).httpProxy, prefs.httpProxy);
    if (round === 1) {
      const service = (await host.ensureProject(randomUUID(), projectId)).service;
      const ticket = await host.request("web.ticket", {
        origin: "areal-ui://app",
        ownerNonce: host.hello.ownerNonce,
        expectedGeneration: host.generation,
      });
      const ws = new WS(ticket.websocketUrl, { origin: ticket.origin, followRedirects: false });
      await once(ws, "open");
      try {
        const responses = new Map();
        ws.on("message", (bytes) => {
          const frame = JSON.parse(bytes);
          if (frame.id) responses.set(frame.id, frame);
        });
        const request = async (method, params, extra = {}) => {
          const id = randomUUID();
          ws.send(JSON.stringify({ version: 1, id, method, params, ...extra }));
          const frame = await until(() => {
            assert.equal(ws.readyState, WS.OPEN, method + " connection lost");
            return responses.get(id);
          }, method);
          assert(!frame.error, method + " " + JSON.stringify(frame.error));
          return frame.result;
        };
        await request("hello", {
          protocolVersions: [1],
          capabilities: ["gui-read-v1", "gui-write-v1"],
          ticket: ticket.ticket,
          expectedGeneration: host.generation,
        });
        const context = {
          projectId,
          serviceGeneration: service.generation,
          gatewayGeneration: host.generation,
          grantRevision: 0,
        };
        const opened = await request(
          "session.open",
          { threadId, view: "conversation" },
          { context: { projectId, serviceGeneration: service.generation } },
        );
        assert.equal(opened.projectId, projectId);
        assert.equal(opened.threadId, threadId);
        assert.equal(opened.serviceGeneration, service.generation);
        const commandId = randomUUID();
        const send = () =>
          request(
            "session.send",
            { threadId, text: "Resume a stored conversation", expectedConfigRevision: 1 },
            { context, commandId },
          );
        const sent = await send();
        assert.equal(sent.admissionState, "accepted");
        assert.equal((await send()).turnId, sent.turnId);
        const core = await connect(service.endpoint, service.authFile);
        coreClients.push(core);
        await until(async () => {
          const { thread } = await core.call("thread/read", { threadId, includeTurns: true });
          assert.equal(thread.turns.length, 1);
          assert.equal(thread.dynamicTools?.length ?? 0, 0);
          return thread.turns[0].status === "completed";
        }, "ordinary text on restored browser thread");
        await core.close();
      } finally {
        ws.close();
      }
      await until(
        () => {
          const db = new DatabaseSync(join(home, "host/schedules.db"), { readOnly: true });
          try {
            const rows = db
              .prepare("SELECT status FROM scheduled_task_runs WHERE task_id=?")
              .all(task.id);
            assert(rows.length <= 1, "duplicate schedule slot");
            return rows.length === 1 && rows[0].status === "completed";
          } finally {
            db.close();
          }
        },
        "one completed scheduled run",
        90000,
      );
    }
    newParent.close();
    await stopHost();
    await absent();
  }
  assert.equal(generations.size, 3);
  const diagnostics = await readFile(join(home, "host.log"), "utf8");
  for (const code of ["INVALID_PARAMS", "COMMAND_FAILED"]) {
    const count = diagnostics.split(code).length - 1;
    assert.equal(count, 0, code);
    evidence[code] = count;
  }
  evidence.generations = generations.size;
  evidence.checks.push(
    "Two cold restarts, single text turn, single completed SQLite run and no old tree recreation",
  );
}

async function execute(options) {
  await setup(options?.electronCandidate);
  let failure;
  try {
    if (options?.cutover) await cutover();
    else await browserCandidate(options);
    browserModel = undefined;
    if (!options) await otherSchedules();
  } catch (error) {
    failure = error;
    evidence.error = { message: error.message, stack: error.stack };
  } finally {
    for (const core of coreClients) core.socket.close();
    host.close();
    const cleanup = new HostClient();
    let cleanupIdentity;
    try {
      await cleanup.connect(home);
      const identity = JSON.parse(
        await readFile(join(home, "host/auth-binding.json"), "utf8"),
      ).identity;
      assert.equal(identity.hostId, cleanup.hostId);
      assert.equal(identity.generation, cleanup.generation);
      cleanupIdentity = identity;
      const receipt = await cleanup.stop(randomUUID(), cleanup.generation, "cancel");
      assert.equal(receipt.state, "completed");
      cleanup.close();
      await waitExit(identity.pid);
      evidence.cleanup.push({ pid: identity.pid, stopped: true, receipt });
    } catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) {
        evidence.cleanup.push({ error: error.message });
        failure ??= error;
        if (cleanupIdentity) {
          const current = JSON.parse(
            await readFile(join(home, "host/auth-binding.json"), "utf8"),
          ).identity;
          assert.deepEqual(
            current,
            cleanupIdentity,
            "failed cleanup still targets the same test Host",
          );
          cleanup.close();
          process.kill(current.pid, "SIGTERM");
          await waitExit(current.pid);
          evidence.cleanup.push({ pid: current.pid, forcedAfterFailure: true, stopped: true });
        }
      }
    } finally {
      cleanup.close();
    }
    model.closeAllConnections();
    await new Promise((done) => model.close(done));
    evidence.state = failure ? "failed" : "passed";
    await writeFile(join(root, "result.json"), JSON.stringify(evidence, null, 2) + "\n");
  }
  console.log(JSON.stringify({ state: evidence.state, root, checks: evidence.checks }));
  if (failure) throw failure;
  return evidence;
}

// 夹具包含独立的 Host、调度模型和原生浏览器，调用方在排空并接管后执行检查。
let active = false;
export async function withBrowserCandidate(options) {
  assert.equal(typeof (options.electronCandidate ?? options.run), "function");
  assert(!active, "Only one candidate per process");
  active = true;
  try {
    modelFailure = undefined;
    coreClients.length = 0;
    return await execute(options);
  } finally {
    active = false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--cutover")) await execute({ cutover: true });
  else if (process.argv.includes("--tool-audit")) await execute({ audit: true });
  else if (process.argv.includes("--headed")) await execute({ headed: true });
  else {
    // 每次启动独立 Host、项目、模型及站点，避免跨用例复用调度或审批。
    execFileSync(process.execPath, [process.argv[1], "--headed"], { stdio: "inherit" });
    await execute();
  }
}
